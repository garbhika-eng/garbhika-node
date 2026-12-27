// The request limiters. The numbers live in config/limits.js.
import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import { limitFor } from '../config/limits.js'
import { DatabaseStore, FastStore } from '../services/limit-store.js'
import { verifyToken, ACCESS_CLAIMS } from '../services/tokens.js'

const message = { message: 'You have done that too many times. Please wait a little and try again.' }

/** A limit per network address (or per `options.keyGenerator`), kept in the database. */
export function limiter(name, options = {}) {
  const { limit, windowMs } = limitFor(name)
  return rateLimit({ windowMs, limit, standardHeaders: 'draft-8', legacyHeaders: false, identifier: name, message, store: new DatabaseStore(name), ...options })
}

/** Limit keyed by the signed-in account (falling back to the address), for use after requireAuth. */
export const accountLimit = name => limiter(name, { keyGenerator: req => req.user?.id || ipKeyGenerator(req.ip) })

// A valid access token names the account; anything else (none, expired, forged) counts against the address.
function signedInId(req) {
  if (req.limitActor !== undefined) return req.limitActor
  const value = req.headers.authorization || ''
  let id = null
  if (value.startsWith('Bearer ')) {
    try {
      const payload = verifyToken(value.slice(7), ACCESS_CLAIMS)
      if (payload.purpose === 'access') id = String(payload.sub)
    } catch { /* counted by address */ }
  }
  return (req.limitActor = id)
}

const isRead = req => ['GET', 'HEAD', 'OPTIONS'].includes(req.method)

/** The limits every /api request passes: signed out per address, signed in per account (reads and changes apart). */
export function broadLimits(overrides = {}) {
  const broad = (name, applies, keyGenerator) => limiter(name, {
    store: new FastStore(name),
    skip: req => !applies(req),
    keyGenerator,
    message: { message: 'Too many requests. Please wait a moment and try again.' },
    ...(overrides[name] ? { limit: overrides[name] } : {}),
  })
  return [
    broad('public', req => !signedInId(req), req => ipKeyGenerator(req.ip)),
    broad('read', req => Boolean(signedInId(req)) && isRead(req), signedInId),
    broad('write', req => Boolean(signedInId(req)) && !isRead(req), signedInId),
  ]
}

const quotas = new Map()
/** Counts one use of a limit for `key` and returns false once it is used up. For limits the answer must not reveal. */
export async function takeQuota(name, key) {
  const { limit, windowMs } = limitFor(name)
  let store = quotas.get(name)
  if (!store) quotas.set(name, store = new DatabaseStore(name))
  store.init({ windowMs })
  return (await store.increment(key)).totalHits <= limit
}
