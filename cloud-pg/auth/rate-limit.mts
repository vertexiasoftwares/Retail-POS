import type { Pool } from 'pg'

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  retryAfterSeconds: number
}

export async function consumeRateLimit(
  pool: Pool,
  rateKey: string,
  maxAttempts: number,
  windowMs: number,
  now = new Date(),
): Promise<RateLimitResult> {
  const nextReset = new Date(now.getTime() + windowMs)
  const res = await pool.query<{ attempt_count: number; reset_at: Date }>(
    `INSERT INTO auth_rate_limits (rate_key, attempt_count, reset_at)
     VALUES ($1, 1, $2)
     ON CONFLICT (rate_key) DO UPDATE SET
       attempt_count = CASE
         WHEN auth_rate_limits.reset_at <= $3 THEN 1
         ELSE auth_rate_limits.attempt_count + 1
       END,
       reset_at = CASE
         WHEN auth_rate_limits.reset_at <= $3 THEN $2
         ELSE auth_rate_limits.reset_at
       END
     RETURNING attempt_count, reset_at`,
    [rateKey, nextReset.toISOString(), now.toISOString()],
  )

  const row = res.rows[0]
  const count = Number(row.attempt_count)
  const resetAtMs = new Date(row.reset_at).getTime()
  const retryAfterSeconds = Math.max(1, Math.ceil((resetAtMs - now.getTime()) / 1000))

  return {
    allowed: count <= maxAttempts,
    remaining: Math.max(0, maxAttempts - count),
    retryAfterSeconds,
  }
}

export async function clearRateLimit(pool: Pool, rateKey: string): Promise<void> {
  await pool.query('DELETE FROM auth_rate_limits WHERE rate_key = $1', [rateKey])
}
