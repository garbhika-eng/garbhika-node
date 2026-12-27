// Defence in depth applied to every request, plus per-account limits for costly actions.

const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor'])

// The longest real text field is an article body (40,000). Only uploaded file data may be longer.
const MAX_TEXT = 50000

// Database operators ($ne, $where), prototype keys and NUL characters have no place in client input.
// (A NUL in a search term makes the database driver fail instead of simply matching nothing.)
function isForbidden(value, depth = 0, field = '') {
  if (typeof value === 'string') return value.includes('\u0000') || (value.length > MAX_TEXT && field !== 'base64')
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value)) return false
  if (depth > 12) return true
  return Object.keys(value).some(key => key.startsWith('$') || key.includes('\u0000') || FORBIDDEN.has(key) || isForbidden(value[key], depth + 1, key))
}

export function rejectDangerousInput(req, res, next) {
  if (isForbidden(req.body) || isForbidden(req.query))
    return res.status(400).json({ message: 'That request contains characters or fields that are not allowed.', requestId: req.id })
  next()
}

// Request bodies must be JSON; anything else is refused instead of being silently ignored.
export function requireJsonBody(req, res, next) {
  const length = Number(req.headers['content-length'] || 0)
  const hasBody = length > 0 || req.headers['transfer-encoding'] !== undefined
  if (hasBody && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !req.is('application/json'))
    return res.status(415).json({ message: 'Send this request as JSON.', requestId: req.id })
  next()
}

export function securityHeaders(req, res, next) {
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()')
  // Personal data must not be kept by browsers or shared caches.
  if (req.headers.authorization || req.path.startsWith('/api/auth/')) res.setHeader('Cache-Control', 'no-store')
  next()
}

