import { randomUUID } from 'node:crypto'

// Gives every request an id so a log line can be matched to an error report.
export function requestId(req, res, next) {
  // A caller's id is kept only if it cannot distort a log line.
  const given = String(req.headers['x-request-id'] || '')
  req.id = /^[A-Za-z0-9._-]{1,64}$/.test(given) ? given : randomUUID()
  res.setHeader('X-Request-Id', req.id)
  next()
}

// Express 5 leaves req.body undefined when a request has no JSON body; default it so handlers can read fields safely.
export function ensureBody(req, _res, next) {
  req.body ??= {}
  next()
}
