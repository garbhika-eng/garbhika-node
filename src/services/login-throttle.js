// Limits password guessing per account, not only per network address.
//   - 5 wrong passwords from one address  -> that address is locked for this account for 15 minutes
//   - 20 wrong passwords from anywhere    -> the account's password sign-in is locked for 15 minutes
// Attempts are counted before the password is checked, so guesses sent at the same moment cannot slip past.
// Unknown accounts are counted the same way, so the answer never reveals whether an email exists.
//
// A browser that has signed in to an account before carries a signed "known device" cookie and gets its own
// five tries, so strangers guessing that account's password cannot lock the owner out (OWASP device cookies).
import mongoose from 'mongoose'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { assert } from '../utils/validation.js'
import { limitFor } from '../config/limits.js'
import { cookieOptions } from '../care/session-portals.js'


export const LoginThrottle = mongoose.model('LoginThrottle', new mongoose.Schema({
  key: { type: String, unique: true },
  account: { type: String, index: true },
  count: Number,
  expiresAt: { type: Date, index: { expires: 0 } },
}))

const digest = value => createHash('sha256').update(value).digest('hex')

const DEVICE_DAYS = 90
const deviceCookie = account => 'garbhika_known_' + account.slice(0, 16)
const deviceMac = (account, id) => createHmac('sha256', process.env.JWT_SECRET).update(`known-device|${account}|${id}`).digest('hex')

function knownDevice(req, account) {
  const prefix = deviceCookie(account) + '='
  const raw = (req.headers.cookie || '').split(';').map(v => v.trim()).find(v => v.startsWith(prefix))?.slice(prefix.length)
  const [, id, mac] = /^([a-f0-9]{32})\.([a-f0-9]{64})$/.exec(raw || '') || []
  return id && timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(deviceMac(account, id), 'hex')) ? id : null
}

/** Call after a correct password: marks this browser as one the account's owner uses. */
export function rememberDevice(req, res, identity) {
  const account = digest(identity)
  if (knownDevice(req, account)) return
  const id = randomBytes(16).toString('hex')
  res.append('Set-Cookie', `${deviceCookie(account)}=${id}.${deviceMac(account, id)}; ${cookieOptions()}Max-Age=${DEVICE_DAYS * 86400}`)
}

async function take(key, account, name) {
  const { limit, windowMs } = limitFor(name)
  const now = new Date()
  const open = { $gt: ['$expiresAt', now] }
  const row = await LoginThrottle.findOneAndUpdate({ key }, [{ $set: {
    account: { $literal: account },
    count: { $cond: [open, { $add: ['$count', 1] }, 1] },
    expiresAt: { $cond: [open, '$expiresAt', new Date(+now + windowMs)] },
  } }], { upsert: true, returnDocument: 'after', updatePipeline: true })
  return row.count <= limit
}

/** Runs `check` (a password comparison) only while the account still has attempts left. */
export async function guardPassword(req, identity, check) {
  const account = digest(identity)
  const device = knownDevice(req, account)
  const deviceKey = device && digest(`device|${account}|${device}`)
  const allowed = device
    ? await take(deviceKey, account, 'login-fail')
    : await take(digest(`${identity}|${req.ip}`), account, 'login-fail') && await take(account, account, 'login-fail-account')
  if (!allowed) {
    const { windowMs } = limitFor('login-fail')
    assert(false, `Too many incorrect attempts. Wait ${Math.ceil(windowMs / 60000)} minutes, or reset your password.`, 429, windowMs / 1000)
  }
  const matched = await check()
  // The owner signing in on a known device must not hand a guesser elsewhere a fresh set of tries.
  if (matched) await LoginThrottle.deleteMany(device ? { key: deviceKey } : { account })
  return matched
}

/** Called after a password has been reset through a verified channel. */
export const clearPasswordLocks = (...identities) => LoginThrottle.deleteMany({ account: { $in: identities.map(digest) } })
