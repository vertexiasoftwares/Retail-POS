import type { Db } from 'mongodb'

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  retryAfterSeconds: number
}

export async function consumeRateLimit(
  registryDb: Db,
  key: string,
  maxAttempts: number,
  windowMs: number,
): Promise<RateLimitResult> {
  const now = new Date()
  const nextReset = new Date(now.getTime() + windowMs)
  const col = registryDb.collection('rate_limits')

  const existing = await col.findOne<{ count: number; resetAt: Date }>({ key })
  if (!existing || new Date(existing.resetAt).getTime() <= now.getTime()) {
    await col.updateOne(
      { key },
      { $set: { key, count: 1, resetAt: nextReset } },
      { upsert: true },
    )
    return { allowed: true, remaining: Math.max(0, maxAttempts - 1), retryAfterSeconds: 0 }
  }

  const updated = await col.findOneAndUpdate(
    { key },
    { $inc: { count: 1 } },
    { returnDocument: 'after' },
  )
  const count = Number(updated?.count ?? existing.count + 1)
  const resetAtMs = new Date(existing.resetAt).getTime()
  const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now.getTime()) / 1000))
  return {
    allowed: count <= maxAttempts,
    remaining: Math.max(0, maxAttempts - count),
    retryAfterSeconds: count <= maxAttempts ? 0 : retryAfterSeconds,
  }
}

export async function clearRateLimit(registryDb: Db, key: string): Promise<void> {
  await registryDb.collection('rate_limits').deleteOne({ key }).catch(() => {})
}
