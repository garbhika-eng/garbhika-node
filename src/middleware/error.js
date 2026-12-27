import { logger } from '../config/logger.js'

export function notFound(req, res) {
  res.status(404).json({ message: 'We could not find that page or action. Please check the link and try again.', requestId: req.id })
}

export function errorHandler(error, req, res, _next) {
  if (error?.code === 11000) {
    const message = error.keyPattern?.email === 1
      ? 'An account with this email already exists. Sign in or reset your password.'
      : 'This record already exists.'
    return res.status(409).json({ message, requestId: req.id })
  }
  if (error?.name === 'CastError') return res.status(400).json({ message: 'Invalid identifier.', requestId: req.id })
  if (error?.name === 'ValidationError') {
    return res.status(400).json({ message: 'Some information needs attention. Please review the form and try again.', requestId: req.id })
  }
  // The database is away: say "try again", not "something broke".
  if (/^Mongo(oseServerSelection|ServerSelection|Network|NetworkTimeout|NotConnected)Error$/.test(error?.name) || /buffering timed out/.test(error?.message || '')) {
    logger.error('Database unavailable', { requestId: req.id, path: req.path, error: error.message })
    res.setHeader('Retry-After', '10')
    return res.status(503).json({ message: 'Sorry, this service is temporarily unavailable. Please try again shortly.', requestId: req.id })
  }
  const requestedStatus = error.status || error.statusCode
  const status = Number.isInteger(requestedStatus) && requestedStatus >= 400 && requestedStatus <= 599
    ? requestedStatus
    : 500
  if (status >= 500) {
    logger.error('Unhandled error', { requestId: req.id, path: req.path, error: error.message, stack: error.stack })
    return res.status(status).json({
      message: 'Sorry, this service is temporarily unavailable. Please try again shortly.',
      requestId: req.id,
    })
  }
  const message = error.userMessage || 'We could not complete that request. Please check your information and try again.'
  if (error.retryAfter) res.setHeader('Retry-After', String(error.retryAfter))
  res.status(status).json({ message, requestId: req.id, ...(Array.isArray(error.missing) ? { missing: error.missing } : {}), ...(error.code === 'reauth_required' ? { code: error.code, method: error.method } : {}) })
}
