/**
 * Balance Service
 * Core balance operations including regeneration calculation
 */

import type { Database } from 'better-sqlite3'
import type { BalanceRow } from '../types/index.js'
import { getGlobalConfig } from './config.js'
import { createTransaction } from './transaction.js'
import { withTransaction } from '../db/connection.js'
import { InsufficientBalanceError, InvalidTransferError, ValidationError } from '../utils/errors.js'
import { logger } from '../utils/logger.js'
import { getGlobalEffectiveRegenRate } from './roles.js'
import { resolveRoleModifiers, type RoleConfigModifierRow } from './role-resolution.js'

/**
 * Parse a SQLite UTC timestamp (`YYYY-MM-DD HH:MM:SS`) or ISO-8601 string into a Date.
 * SQLite's `datetime('now')` omits the trailing `Z`; passing it directly to `new Date()`
 * interprets it as local time rather than UTC, causing regen drift or instant regen exploits
 * on non-UTC hosts.
 */
export function parseUtcTimestamp(raw: string): Date {
  const trimmed = raw.trim()
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)) {
    return new Date(trimmed.replace(' ', 'T') + 'Z')
  }
  return new Date(trimmed)
}

/**
 * Calculate regenerated balance based on time elapsed
 */
export function calculateRegenBalance(
  storedAmount: number,
  lastRegenAt: Date,
  regenRate: number,
  maxBalance: number,
  now: Date = new Date()
): { currentBalance: number; regenAmount: number } {
  const safeStored = Number.isFinite(storedAmount) ? Math.max(0, storedAmount) : 0
  const safeMax = Number.isFinite(maxBalance) ? Math.max(0, maxBalance) : safeStored
  const safeRate = Number.isFinite(regenRate) && regenRate > 0 ? regenRate : 0

  const lastMs = lastRegenAt.getTime()
  const nowMs = now.getTime()
  const hoursSinceRegen =
    Number.isFinite(lastMs) && Number.isFinite(nowMs)
      ? Math.max(0, (nowMs - lastMs) / (1000 * 60 * 60))
      : 0

  const rawRegen = hoursSinceRegen * safeRate
  const currentBalance = Math.max(0, Math.min(safeMax, safeStored + rawRegen))

  return {
    currentBalance,
    regenAmount: Math.max(0, currentBalance - safeStored),
  }
}

/**
 * Fetch the role configs (with all modifier columns) that apply to a user in a
 * server, keyed by the server's Discord ID.
 */
function fetchRoleConfigsByDiscordId(
  db: Database,
  serverDiscordId: string,
  userRoles: string[]
): RoleConfigModifierRow[] {
  if (userRoles.length === 0) return []

  const placeholders = userRoles.map(() => '?').join(',')
  return db.prepare(`
    SELECT role_discord_id, regen_multiplier, cost_multiplier, max_balance_override, priority
    FROM role_configs
    WHERE server_id = (SELECT id FROM servers WHERE discord_id = ?)
    AND role_discord_id IN (${placeholders})
  `).all(serverDiscordId, ...userRoles) as RoleConfigModifierRow[]
}

/**
 * Fetch the role configs that apply to a user in a server, keyed by the
 * server's INTERNAL id (used by credit-add paths that only have the internal id).
 */
function fetchRoleConfigsByInternalId(
  db: Database,
  internalServerId: string,
  userRoles: string[]
): RoleConfigModifierRow[] {
  if (userRoles.length === 0) return []

  const placeholders = userRoles.map(() => '?').join(',')
  return db.prepare(`
    SELECT role_discord_id, regen_multiplier, cost_multiplier, max_balance_override, priority
    FROM role_configs
    WHERE server_id = ?
    AND role_discord_id IN (${placeholders})
  `).all(internalServerId, ...userRoles) as RoleConfigModifierRow[]
}

/**
 * Get the effective regen rate for a user in a server (with role multipliers)
 */
export function getEffectiveRegenRate(
  db: Database,
  serverId: string,
  userRoles: string[]
): number {
  const { rate } = getEffectiveRegenRateWithRole(db, serverId, userRoles)
  return rate
}

/**
 * Get the effective regen rate along with the role ID that provides it.
 * Uses priority-tier resolution (highest-priority role wins).
 */
export function getEffectiveRegenRateWithRole(
  db: Database,
  serverId: string,
  userRoles: string[]
): { rate: number; roleId: string | null; multiplier: number } {
  const globalConfig = getGlobalConfig()
  const resolved = resolveRoleModifiers(fetchRoleConfigsByDiscordId(db, serverId, userRoles))

  return {
    rate: globalConfig.baseRegenRate * resolved.regenMultiplier,
    roleId: resolved.regenRoleId,
    multiplier: resolved.regenMultiplier,
  }
}

/**
 * Get the effective cost multiplier for a user in a server.
 * Uses priority-tier resolution (highest-priority role wins).
 */
export function getEffectiveCostMultiplier(
  db: Database,
  serverId: string,
  userRoles: string[]
): number {
  return resolveRoleModifiers(fetchRoleConfigsByDiscordId(db, serverId, userRoles)).costMultiplier
}

/**
 * Get the effective max balance for a user in a server.
 *
 * Uses priority-tier resolution and applies the winning role's override
 * DIRECTLY — so a role can now LOWER a user's cap below the global max (e.g.
 * capping a group at 5000 when the global max is higher), not only raise it.
 */
export function getEffectiveMaxBalance(
  db: Database,
  serverId: string,
  userRoles: string[]
): number {
  const globalConfig = getGlobalConfig()
  const resolved = resolveRoleModifiers(fetchRoleConfigsByDiscordId(db, serverId, userRoles))
  return resolved.maxBalanceOverride ?? globalConfig.maxBalance
}

/**
 * Get the effective max balance for a user using their CACHED roles for a server
 * (identified by internal server id). Credit-adding paths (rewards, tips, grants,
 * transfers) don't carry live role context in the request, so we resolve against
 * the roles cached from prior interactions. Falls back to the global max when
 * there is no server context or no cached roles.
 *
 * This is what makes a role cap a *hard* cap: without it, rewards/tips/transfers
 * would let a capped user's balance climb past their role's max.
 */
export function getEffectiveMaxBalanceForCachedRoles(
  db: Database,
  userId: string,
  internalServerId: string | null
): number {
  const globalConfig = getGlobalConfig()
  if (!internalServerId) return globalConfig.maxBalance

  const row = db.prepare(`
    SELECT role_ids FROM user_server_roles WHERE user_id = ? AND server_id = ?
  `).get(userId, internalServerId) as { role_ids: string } | undefined

  if (!row) return globalConfig.maxBalance

  let roleIds: string[]
  try {
    const parsed = JSON.parse(row.role_ids)
    roleIds = Array.isArray(parsed) ? parsed : []
  } catch {
    logger.warn({ userId, internalServerId }, 'Failed to parse cached role_ids for max balance lookup')
    return globalConfig.maxBalance
  }

  if (roleIds.length === 0) return globalConfig.maxBalance

  const resolved = resolveRoleModifiers(fetchRoleConfigsByInternalId(db, internalServerId, roleIds))
  return resolved.maxBalanceOverride ?? globalConfig.maxBalance
}

/**
 * Get balance with lazy regen applied
 */
export function getBalance(
  db: Database,
  userId: string,
  serverId?: string,
  userRoles: string[] = []
): {
  balance: number
  maxBalance: number
  regenRate: number
  effectiveRegenRate: number
  effectiveCostMultiplier: number
  lastRegenAt: Date
} {
  const globalConfig = getGlobalConfig()

  const row = db.prepare(`
    SELECT amount, last_regen_at FROM balances WHERE user_id = ?
  `).get(userId) as BalanceRow | undefined

  if (!row) {
    // Return defaults for non-existent user (they'll be created on first interaction)
    return {
      balance: globalConfig.startingBalance,
      maxBalance: globalConfig.maxBalance,
      regenRate: globalConfig.baseRegenRate,
      effectiveRegenRate: globalConfig.baseRegenRate,
      effectiveCostMultiplier: 1.0,
      lastRegenAt: new Date(),
    }
  }

  const lastRegenAt = parseUtcTimestamp(row.last_regen_at)
  
  // For regen rate: use server context if available, otherwise check global cached roles
  // This implements "best role follows you everywhere"
  let effectiveRegenRate: number
  if (serverId) {
    effectiveRegenRate = getEffectiveRegenRate(db, serverId, userRoles)
  } else {
    // No server context (DMs, API) - use global cached roles
    const globalRegen = getGlobalEffectiveRegenRate(db, userId)
    effectiveRegenRate = globalRegen.rate
  }

  // Max balance and cost multiplier remain server-specific
  const effectiveMaxBalance = serverId
    ? getEffectiveMaxBalance(db, serverId, userRoles)
    : globalConfig.maxBalance
  const effectiveCostMultiplier = serverId
    ? getEffectiveCostMultiplier(db, serverId, userRoles)
    : 1.0

  const { currentBalance } = calculateRegenBalance(
    row.amount,
    lastRegenAt,
    effectiveRegenRate,
    effectiveMaxBalance
  )

  return {
    balance: currentBalance,
    maxBalance: effectiveMaxBalance,
    regenRate: globalConfig.baseRegenRate,
    effectiveRegenRate,
    effectiveCostMultiplier,
    lastRegenAt,
  }
}

/**
 * Apply regeneration to stored balance (call before deduction)
 */
function applyRegen(
  db: Database,
  userId: string,
  regenRate: number,
  maxBalance: number
): number {
  const row = db.prepare(`
    SELECT amount, last_regen_at FROM balances WHERE user_id = ?
  `).get(userId) as BalanceRow | undefined

  if (!row) {
    throw new Error(`Balance not found for user ${userId}`)
  }

  const lastRegenAt = parseUtcTimestamp(row.last_regen_at)
  const { currentBalance, regenAmount } = calculateRegenBalance(
    row.amount,
    lastRegenAt,
    regenRate,
    maxBalance
  )

  // Update stored balance and reset regen timer
  db.prepare(`
    UPDATE balances SET amount = ?, last_regen_at = datetime('now') WHERE user_id = ?
  `).run(currentBalance, userId)

  if (regenAmount > 0) {
    logger.debug({ userId, regenAmount, newBalance: currentBalance }, 'Applied regen')
  }

  return currentBalance
}

/**
 * Deduct credits from a user (atomic operation)
 * Returns the new balance and transaction ID
 *
 * @param serverId - Internal server UUID for transaction logging
 * @param serverDiscordId - Discord server ID for role lookups
 */
export function deductBalance(
  db: Database,
  userId: string,
  amount: number,
  serverId: string,
  serverDiscordId: string,
  userRoles: string[],
  botDiscordId: string,
  messageId: string
): { balanceAfter: number; transactionId: string } {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new ValidationError('Deduction amount must be a non-negative finite number', 'amount')
  }

  return withTransaction(db, () => {
    const effectiveRegenRate = getEffectiveRegenRate(db, serverDiscordId, userRoles)
    const effectiveMaxBalance = getEffectiveMaxBalance(db, serverDiscordId, userRoles)

    // Apply regen first
    const currentBalance = applyRegen(db, userId, effectiveRegenRate, effectiveMaxBalance)

    if (currentBalance < amount) {
      throw new InsufficientBalanceError(amount, currentBalance)
    }

    const newBalance = currentBalance - amount

    // Update balance
    db.prepare(`
      UPDATE balances SET amount = ? WHERE user_id = ?
    `).run(newBalance, userId)

    // Log transaction
    const transaction = createTransaction(db, {
      serverId,
      type: 'spend',
      fromUserId: userId,
      toUserId: null,
      botDiscordId,
      amount: -amount,
      balanceAfter: newBalance,
      metadata: { messageId },
    })

    logger.info({
      userId,
      amount,
      balanceAfter: newBalance,
      botDiscordId,
    }, 'Deducted balance')

    return {
      balanceAfter: newBalance,
      transactionId: transaction.id,
    }
  })
}

/**
 * Deduct credits from a user (simple version for bounty stars and other non-bot deductions)
 * The cost goes to void (deflationary - not transferred to anyone)
 */
export function deductBalanceSimple(
  db: Database,
  userId: string,
  amount: number,
  serverId: string | null,
  type: 'bounty_star' | 'spend',
  metadata?: Record<string, unknown>
): { balanceAfter: number; transactionId: string } {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new ValidationError('Deduction amount must be a non-negative finite number', 'amount')
  }

  return withTransaction(db, () => {
    const globalConfig = getGlobalConfig()

    // Respect the user's role-based cap (via cached roles) as the regen ceiling
    const effectiveMaxBalance = getEffectiveMaxBalanceForCachedRoles(db, userId, serverId)

    // Apply regen first
    const currentBalance = applyRegen(
      db,
      userId,
      globalConfig.baseRegenRate,
      effectiveMaxBalance
    )

    if (currentBalance < amount) {
      throw new InsufficientBalanceError(amount, currentBalance)
    }

    const newBalance = currentBalance - amount

    // Update balance
    db.prepare(`
      UPDATE balances SET amount = ? WHERE user_id = ?
    `).run(newBalance, userId)

    // Log transaction
    const transaction = createTransaction(db, {
      serverId,
      type: 'spend', // Use 'spend' type for transaction logging
      fromUserId: userId,
      toUserId: null,
      amount: -amount,
      balanceAfter: newBalance,
      metadata: { ...metadata, subtype: type },
    })

    logger.info({
      userId,
      amount,
      balanceAfter: newBalance,
      type,
    }, 'Deducted balance (simple)')

    return {
      balanceAfter: newBalance,
      transactionId: transaction.id,
    }
  })
}

/**
 * Add credits to a user (for grants, rewards, transfers)
 */
export function addBalance(
  db: Database,
  userId: string,
  amount: number,
  serverId: string | null,
  type: 'grant' | 'reward' | 'tip' | 'transfer' | 'revoke',
  metadata?: Record<string, unknown>
): { balanceAfter: number; transactionId: string } {
  if (!Number.isFinite(amount)) {
    throw new ValidationError('Amount must be a finite number', 'amount')
  }
  if (type !== 'revoke' && amount < 0) {
    throw new ValidationError('Credit amount must be non-negative', 'amount')
  }

  return withTransaction(db, () => {
    const globalConfig = getGlobalConfig()

    // Respect the recipient's role-based cap (via cached roles). This makes a
    // role max a *hard* cap: rewards/tips/grants can no longer push a capped
    // user past their role's max (and can fill a VIP up to a raised cap).
    const effectiveMaxBalance = getEffectiveMaxBalanceForCachedRoles(db, userId, serverId)

    // Apply regen first (use global rate since we might not have live server context)
    const currentBalance = applyRegen(
      db,
      userId,
      globalConfig.baseRegenRate,
      effectiveMaxBalance
    )

    // Clamp both ends: never exceed effective cap and never go negative (e.g. on revoke).
    const newBalance = Math.max(0, Math.min(effectiveMaxBalance, currentBalance + amount))

    // Update balance
    db.prepare(`
      UPDATE balances SET amount = ? WHERE user_id = ?
    `).run(newBalance, userId)

    // Log transaction
    const transaction = createTransaction(db, {
      serverId,
      type,
      fromUserId: null,
      toUserId: userId,
      amount: amount,
      balanceAfter: newBalance,
      metadata,
    })

    logger.info({
      userId,
      amount,
      balanceAfter: newBalance,
      type,
    }, 'Added balance')

    return {
      balanceAfter: newBalance,
      transactionId: transaction.id,
    }
  })
}

/**
 * Transfer credits between users
 */
export function transferBalance(
  db: Database,
  fromUserId: string,
  toUserId: string,
  amount: number,
  serverId: string,
  note?: string
): {
  fromBalanceAfter: number
  toBalanceAfter: number
  transactionId: string
} {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new InvalidTransferError('Amount must be a positive finite number')
  }
  if (fromUserId === toUserId) {
    throw new InvalidTransferError('Cannot transfer to yourself')
  }

  return withTransaction(db, () => {
    const globalConfig = getGlobalConfig()

    // Each party's regen ceiling / cap respects their own role-based max
    const fromMaxBalance = getEffectiveMaxBalanceForCachedRoles(db, fromUserId, serverId)
    const toMaxBalance = getEffectiveMaxBalanceForCachedRoles(db, toUserId, serverId)

    // Apply regen to sender
    const fromCurrentBalance = applyRegen(
      db,
      fromUserId,
      globalConfig.baseRegenRate,
      fromMaxBalance
    )

    if (fromCurrentBalance < amount) {
      throw new InsufficientBalanceError(amount, fromCurrentBalance)
    }

    // Apply regen to receiver
    const toCurrentBalance = applyRegen(
      db,
      toUserId,
      globalConfig.baseRegenRate,
      toMaxBalance
    )

    const fromNewBalance = fromCurrentBalance - amount
    const toNewBalance = Math.min(toMaxBalance, toCurrentBalance + amount)

    // Update sender
    db.prepare(`
      UPDATE balances SET amount = ? WHERE user_id = ?
    `).run(fromNewBalance, fromUserId)

    // Update receiver
    db.prepare(`
      UPDATE balances SET amount = ? WHERE user_id = ?
    `).run(toNewBalance, toUserId)

    // Log transaction (from sender's perspective)
    const transaction = createTransaction(db, {
      serverId,
      type: 'transfer',
      fromUserId,
      toUserId,
      amount: amount,
      balanceAfter: fromNewBalance,
      metadata: note ? { note } : {},
    })

    logger.info({
      fromUserId,
      toUserId,
      amount,
      fromBalanceAfter: fromNewBalance,
      toBalanceAfter: toNewBalance,
    }, 'Transferred balance')

    return {
      fromBalanceAfter: fromNewBalance,
      toBalanceAfter: toNewBalance,
      transactionId: transaction.id,
    }
  })
}
