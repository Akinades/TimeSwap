/** Minimum password length for create / reset (admin + users). */
export const MIN_PASSWORD_LENGTH = 8

/** Soft cap for workspace JSON body (bytes of stringified companies). */
export const MAX_WORKSPACE_JSON_CHARS = 4_000_000

/** Soft cap for total attendance rows across all companies. */
export const MAX_WORKSPACE_RECORDS = 100_000

/** Same-origin only — SPA and API are served together. */
export function corsOptionsFromEnv() {
  return { origin: false }
}

/**
 * Simple in-memory rate limiter (per process). Enough for a single Node instance.
 */
export function createRateLimiter({
  windowMs = 15 * 60 * 1000,
  max = 20,
  keyFn = (req) => req.ip || 'unknown',
  message = 'Too many requests',
} = {}) {
  const hits = new Map()

  function prune(now) {
    for (const [key, entry] of hits) {
      if (now - entry.start >= windowMs) hits.delete(key)
    }
  }

  return function rateLimit(req, res, next) {
    const now = Date.now()
    if (hits.size > 5000) prune(now)
    const key = keyFn(req)
    let entry = hits.get(key)
    if (!entry || now - entry.start >= windowMs) {
      entry = { start: now, count: 0 }
      hits.set(key, entry)
    }
    entry.count += 1
    const remaining = Math.max(0, max - entry.count)
    res.setHeader('X-RateLimit-Limit', String(max))
    res.setHeader('X-RateLimit-Remaining', String(remaining))
    if (entry.count > max) {
      const retrySec = Math.ceil((windowMs - (now - entry.start)) / 1000)
      res.setHeader('Retry-After', String(retrySec))
      return res.status(429).json({ error: message })
    }
    next()
  }
}

export function assertWorkspacePayload(companies) {
  if (!Array.isArray(companies)) {
    const err = new Error('companies must be an array')
    err.status = 400
    throw err
  }
  let records = 0
  for (const company of companies) {
    const list = company?.records
    if (Array.isArray(list)) records += list.length
    if (records > MAX_WORKSPACE_RECORDS) {
      const err = new Error(
        `ข้อมูลใหญ่เกินไป (เกิน ${MAX_WORKSPACE_RECORDS.toLocaleString()} รายการ)`,
      )
      err.status = 413
      throw err
    }
  }
  const size = JSON.stringify(companies).length
  if (size > MAX_WORKSPACE_JSON_CHARS) {
    const err = new Error('ข้อมูลใหญ่เกินไป กรุณาแบ่งเดือนหรือลบข้อมูลเก่า')
    err.status = 413
    throw err
  }
}
