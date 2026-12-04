import { describe, it, expect, beforeEach, vi } from 'vitest'
import type { Database as BetterSqliteDatabase } from 'better-sqlite3'

// Silence pino logger and decouple test runs from external native logger deps.
vi.mock('../utils/logger.js', () => {
  const noop = () => {}
  const logger = {
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => logger,
  }
  return { logger, createLogger: () => logger, log: logger }
})

// Decouple db/connection.ts import of native better-sqlite3 so tests can execute
// against an in-memory SQLite adapter in environments without compiled native addons.
vi.mock('better-sqlite3', () => ({ default: class {} }))

const { SCHEMA } = await import('../db/schema.js')
const { withTransaction } = await import('../db/connection.js')
const { clearConfigCache, setConfigDatabase } = await import('./config.js')
const {
  parseUtcTimestamp,
  calculateRegenBalance,
  getBalance,
  deductBalance,
  deductBalanceSimple,
  addBalance,
  transferBalance,
} = await import('./balance.js')
const {
  InsufficientBalanceError,
  InvalidTransferError,
  ValidationError,
} = await import('../utils/errors.js')

/**
 * Create an in-memory SQLite database implementing the subset of better-sqlite3's
 * synchronous API used by balance/config/transaction services.
 * Works under Bun (`bun:sqlite`) and Node (`node:sqlite`).
 */
async function createInMemoryDb(): Promise<{
  db: BetterSqliteDatabase
  immediateCalls: () => number
  close: () => void
}> {
  let raw: {
    exec: (sql: string) => void
    prepare: (sql: string) => {
      get: (...args: unknown[]) => unknown
      all: (...args: unknown[]) => unknown[]
      run: (...args: unknown[]) => { changes: number }
    }
    close: () => void
  }

  if (typeof (globalThis as Record<string, unknown>).Bun !== 'undefined') {
    const { Database } = await import('bun:sqlite')
    const bunDb = new Database(':memory:')
    raw = {
      exec: (sql: string) => {
        bunDb.exec(sql)
      },
      prepare: (sql: string) => {
        const stmt = bunDb.query(sql)
        return {
          get: (...args: unknown[]) => stmt.get(...(args as [])),
          all: (...args: unknown[]) => stmt.all(...(args as [])),
          run: (...args: unknown[]) => {
            const res = stmt.run(...(args as [])) as { changes?: number } | undefined
            return { changes: res?.changes ?? 0 }
          },
        }
      },
      close: () => bunDb.close(),
    }
  } else {
    const { DatabaseSync } = await import('node:sqlite')
    const nodeDb = new DatabaseSync(':memory:')
    raw = {
      exec: (sql: string) => {
        nodeDb.exec(sql)
      },
      prepare: (sql: string) => {
        const stmt = nodeDb.prepare(sql)
        return {
          get: (...args: unknown[]) => stmt.get(...(args as [])),
          all: (...args: unknown[]) => stmt.all(...(args as [])),
          run: (...args: unknown[]) => {
            const res = stmt.run(...(args as [])) as { changes?: number | bigint }
            return { changes: Number(res?.changes ?? 0) }
          },
        }
      },
      close: () => nodeDb.close(),
    }
  }

  raw.exec('PRAGMA foreign_keys = ON;')
  raw.exec(SCHEMA)

  let immediateCount = 0
  let txDepth = 0

  const adapter = {
    exec: (sql: string) => raw.exec(sql),
    pragma: (p: string) => raw.exec(`PRAGMA ${p};`),
    prepare: (sql: string) => raw.prepare(sql),
    transaction: <T>(fn: () => T) => {
      const runTx = (mode: 'DEFERRED' | 'IMMEDIATE') => {
        if (mode === 'IMMEDIATE') immediateCount++
        const outer = txDepth === 0
        txDepth++
        if (outer) raw.exec(`BEGIN ${mode}`)
        try {
          const result = fn()
          if (outer) raw.exec('COMMIT')
          return result
        } catch (err) {
          if (outer) raw.exec('ROLLBACK')
          throw err
        } finally {
          txDepth--
        }
      }
      const wrapped = (() => runTx('DEFERRED')) as (() => T) & { immediate: () => T }
      wrapped.immediate = () => runTx('IMMEDIATE')
      return wrapped
    },
    close: () => raw.close(),
  } as unknown as BetterSqliteDatabase

  return {
    db: adapter,
    immediateCalls: () => immediateCount,
    close: () => raw.close(),
  }
}

function seedUser(
  db: BetterSqliteDatabase,
  id: string,
  discordId: string,
  amount: number,
  lastRegenSql = "datetime('now')"
): void {
  db.prepare(`INSERT INTO users (id, discord_id, username) VALUES (?, ?, ?)`).run(
    id,
    discordId,
    `user-${id}`
  )
  db.prepare(
    `INSERT INTO balances (user_id, amount, last_regen_at) VALUES (?, ?, ${lastRegenSql})`
  ).run(id, amount)
}

function seedServer(db: BetterSqliteDatabase, id: string, discordId: string): void {
  db.prepare(`INSERT INTO servers (id, discord_id, config) VALUES (?, ?, '{}')`).run(
    id,
    discordId
  )
}

describe('parseUtcTimestamp & calculateRegenBalance', () => {
  it('parses SQLite datetime("now") strings strictly as UTC', () => {
    const parsed = parseUtcTimestamp('2026-07-31 12:34:56')
    expect(parsed.toISOString()).toBe('2026-07-31T12:34:56.000Z')
  })

  it('preserves ISO-8601 timestamps with explicit timezone offsets', () => {
    expect(parseUtcTimestamp('2026-07-31T12:34:56Z').toISOString()).toBe(
      '2026-07-31T12:34:56.000Z'
    )
    expect(parseUtcTimestamp('2026-07-31T05:34:56-07:00').toISOString()).toBe(
      '2026-07-31T12:34:56.000Z'
    )
  })

  it('computes regen deterministically and caps at maxBalance', () => {
    const t0 = new Date('2026-07-31T10:00:00Z')
    const t2h = new Date('2026-07-31T12:00:00Z')
    const res = calculateRegenBalance(20, t0, 10, 100, t2h)
    expect(res.currentBalance).toBe(40)
    expect(res.regenAmount).toBe(20)

    const capped = calculateRegenBalance(95, t0, 10, 100, t2h)
    expect(capped.currentBalance).toBe(100)
    expect(capped.regenAmount).toBe(5)
  })

  it('guards against future clock skew, invalid dates, negative rates, and lowered caps', () => {
    const now = new Date('2026-07-31T12:00:00Z')
    const future = new Date('2026-07-31T14:00:00Z')

    expect(calculateRegenBalance(50, future, 10, 100, now)).toEqual({
      currentBalance: 50,
      regenAmount: 0,
    })

    expect(calculateRegenBalance(50, new Date('invalid'), 10, 100, now)).toEqual({
      currentBalance: 50,
      regenAmount: 0,
    })

    expect(calculateRegenBalance(50, new Date('2026-07-31T10:00:00Z'), -5, 100, now)).toEqual({
      currentBalance: 50,
      regenAmount: 0,
    })

    // When stored balance exceeds a lowered cap, regenAmount must never be negative.
    const lowered = calculateRegenBalance(150, now, 10, 100, now)
    expect(lowered.currentBalance).toBe(100)
    expect(lowered.regenAmount).toBe(0)
  })
})

describe('balance service — conservation, double-spend, and concurrency guards', () => {
  let db: BetterSqliteDatabase
  let immediateCalls: () => number
  let closeDb: () => void

  beforeEach(async () => {
    clearConfigCache()
    const created = await createInMemoryDb()
    db = created.db
    immediateCalls = created.immediateCalls
    closeDb = created.close
    setConfigDatabase(db)
    seedServer(db, 'srv-1', 'discord-srv-1')
    seedUser(db, 'alice', 'discord-alice', 100)
    seedUser(db, 'bob', 'discord-bob', 40)
  })

  it('conserves total ichor across valid peer-to-peer transfers', () => {
    const totalBefore =
      getBalance(db, 'alice', 'discord-srv-1').balance +
      getBalance(db, 'bob', 'discord-srv-1').balance

    const res = transferBalance(db, 'alice', 'bob', 35, 'srv-1', 'tip')
    expect(res.fromBalanceAfter).toBeCloseTo(65, 2)
    expect(res.toBalanceAfter).toBeCloseTo(75, 2)
    expect(res.fromBalanceAfter + res.toBalanceAfter).toBeCloseTo(totalBefore, 2)
    expect(immediateCalls()).toBeGreaterThan(0)
    closeDb()
  })

  it('blocks self-transfer so users cannot mint ichor out of thin air', () => {
    expect(() => transferBalance(db, 'alice', 'alice', 50, 'srv-1')).toThrow(InvalidTransferError)
    const after = db.prepare(`SELECT amount FROM balances WHERE user_id = ?`).get('alice') as {
      amount: number
    }
    expect(after.amount).toBe(100)
    closeDb()
  })

  it('rejects negative, zero, NaN, and Infinity amounts across transfer/deduct/add', () => {
    for (const bad of [-10, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => transferBalance(db, 'alice', 'bob', bad, 'srv-1')).toThrow(InvalidTransferError)
    }

    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        deductBalance(db, 'alice', bad, 'srv-1', 'discord-srv-1', [], 'bot-1', 'msg-1')
      ).toThrow(ValidationError)
      expect(() => deductBalanceSimple(db, 'alice', bad, 'srv-1', 'spend')).toThrow(ValidationError)
    }

    expect(() => addBalance(db, 'alice', -10, 'srv-1', 'grant')).toThrow(ValidationError)
    expect(() => addBalance(db, 'alice', Number.NaN, 'srv-1', 'grant')).toThrow(ValidationError)
    expect(() => addBalance(db, 'alice', Number.NaN, 'srv-1', 'revoke')).toThrow(ValidationError)
    closeDb()
  })

  it('prevents double-spend when repeated deductions exceed available ichor', () => {
    const first = deductBalance(db, 'alice', 70, 'srv-1', 'discord-srv-1', [], 'bot-1', 'msg-1')
    expect(first.balanceAfter).toBeCloseTo(30, 2)

    expect(() =>
      deductBalance(db, 'alice', 70, 'srv-1', 'discord-srv-1', [], 'bot-1', 'msg-2')
    ).toThrow(InsufficientBalanceError)

    const row = db.prepare(`SELECT amount FROM balances WHERE user_id = ?`).get('alice') as {
      amount: number
    }
    expect(row.amount).toBeCloseTo(30, 2)

    const txCount = db
      .prepare(`SELECT COUNT(*) as c FROM transactions WHERE from_user_id = ?`)
      .get('alice') as { c: number }
    expect(txCount.c).toBe(1)
    closeDb()
  })

  it('clamps admin revoke at 0 rather than producing negative balances', () => {
    const res = addBalance(db, 'bob', -999, 'srv-1', 'revoke', { reason: 'audit' })
    expect(res.balanceAfter).toBe(0)

    const row = db.prepare(`SELECT amount FROM balances WHERE user_id = ?`).get('bob') as {
      amount: number
    }
    expect(row.amount).toBe(0)
    closeDb()
  })

  it('correctly interprets SQLite UTC last_regen_at regardless of host timezone', () => {
    seedUser(db, 'charlie', 'discord-charlie', 10, "datetime('now', '-2 hours')")
    const info = getBalance(db, 'charlie', 'discord-srv-1')
    const expected = 10 + 2 * info.effectiveRegenRate
    expect(info.balance).toBeGreaterThanOrEqual(expected - 0.1)
    expect(info.balance).toBeLessThanOrEqual(expected + 0.1)
    closeDb()
  })

  it('enforces hard role balance caps on transfers and grants', () => {
    db.prepare(
      `INSERT INTO role_configs (id, server_id, role_discord_id, regen_multiplier, max_balance_override, cost_multiplier, priority)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run('rc-cap', 'srv-1', 'role-capped', 1.0, 50, 1.0, 10)
    db.prepare(
      `INSERT INTO user_server_roles (user_id, server_id, role_ids) VALUES (?, ?, ?)`
    ).run('bob', 'srv-1', JSON.stringify(['role-capped']))

    const res = transferBalance(db, 'alice', 'bob', 30, 'srv-1')
    expect(res.fromBalanceAfter).toBeCloseTo(70, 2)
    expect(res.toBalanceAfter).toBe(50)

    const granted = addBalance(db, 'bob', 100, 'srv-1', 'grant')
    expect(granted.balanceAfter).toBe(50)
    closeDb()
  })

  it('runs withTransaction in IMMEDIATE mode when supported by the driver', () => {
    const before = immediateCalls()
    const val = withTransaction(db, () => 42)
    expect(val).toBe(42)
    expect(immediateCalls()).toBe(before + 1)
    closeDb()
  })
})
