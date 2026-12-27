// Security events: sign-ins, refused access, session and MFA changes, rejected webhooks, data exports.
// Each event is written to the log stream and kept in the database for a limited time.
// Never pass passwords, codes or tokens in `details`.
import mongoose from 'mongoose'
import { logger } from '../config/logger.js'

const retentionDays = () => Math.max(1, Number(process.env.SECURITY_LOG_RETENTION_DAYS) || 180)

export const SecurityEvent = mongoose.model('SecurityEvent', new mongoose.Schema({
  event: { type: String, index: true },
  result: String,
  actor: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
  actorRole: String,
  target: String,
  requestId: String,
  ip: String,
  method: String,
  path: String,
  details: mongoose.Schema.Types.Mixed,
  createdAt: { type: Date, default: Date.now, index: -1 },
  expiresAt: { type: Date, index: { expires: 0 } },
}))

// A flood of refused requests must not become a flood of database writes.
const counters = new Map()
function underCap(key, limit = 20) {
  const minute = Math.floor(Date.now() / 60000)
  const entry = counters.get(key)
  if (!entry || entry.minute !== minute) {
    if (counters.size > 5000) counters.clear()
    counters.set(key, { minute, count: 1 })
    return true
  }
  return ++entry.count <= limit
}

export function securityEvent(req, event, { result = 'success', actor, target, details } = {}) {
  if (req) req.securityLogged = true
  if (!underCap(`${event}|${result}|${req?.ip}|${actor?.id || ''}`)) return
  const entry = {
    event, result,
    actor: actor?.id || null,
    actorRole: actor?.role,
    target: target === undefined ? undefined : String(target).slice(0, 120),
    requestId: req?.id,
    ip: req?.ip,
    method: req?.method,
    // The path without its query string, which can carry one-time links.
    path: req ? String(req.baseUrl + req.path).slice(0, 200) : undefined,
    details,
  }
  logger.info('security', entry)
  if (mongoose.connection.readyState !== 1) return
  SecurityEvent.create({ ...entry, expiresAt: new Date(Date.now() + retentionDays() * 86400000) })
    .catch(error => logger.error('Failed to store security event', { event, error: error.message }))
}

// Records every request that was refused and not already described by a more specific event.
export function securityMonitor(req, res, next) {
  res.on('finish', () => {
    if (req.securityLogged || ![403, 429].includes(res.statusCode)) return
    securityEvent(req, res.statusCode === 429 ? 'rate_limit.exceeded' : 'access.denied', { result: 'denied', actor: req.user })
  })
  next()
}

// Emails the operations address about events that need a person to look. At most one per kind every 10 minutes.
const alerted = new Map()
export function securityAlert(kind, message) {
  if (!process.env.NOTIFICATION_EMAIL || Date.now() - (alerted.get(kind) || 0) < 600000) return
  alerted.set(kind, Date.now())
  import('./email.js').then(({ sendMailSafely }) => sendMailSafely({
    to: process.env.NOTIFICATION_EMAIL,
    subject: 'Garbhika security alert: ' + kind,
    text: `${message}\n\nTime: ${new Date().toISOString()}\nSee the security events in the admin workspace for details.`,
  }))
}
