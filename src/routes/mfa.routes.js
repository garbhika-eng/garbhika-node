// Second sign-in step (authenticator app, RFC 6238), recovery codes, and "confirm it's you" before sensitive
// actions. Administrators and staff can be required to use it; experts and mothers may turn it on.
import { Router } from 'express'
import User from '../models/User.js'
import { Refresh } from '../care/models.js'
import { requireAuth } from '../middleware/auth.js'
import { assert, clean } from '../utils/validation.js'
import { encrypt, decrypt, issueSession, signAccessToken } from '../care/security.js'
import { verifyToken } from '../services/tokens.js'
import { guardPassword, rememberDevice } from '../services/login-throttle.js'
import { isPrivileged, mfaRequiredByPolicy } from '../services/mfa-policy.js'
import { newSecret, matchTotp, otpauthUrl, newRecoveryCodes, recoveryDigest } from '../services/totp.js'
import { securityEvent, securityAlert } from '../services/security-log.js'
import { recordAudit } from '../services/audit.js'
import { sendMailSafely } from '../services/email.js'
import { disconnectUser } from '../care/realtime.js'

const router = Router()
const SECRET_FIELDS = '+mfaSecret +mfaPending +mfaRecovery +mfaLastStep'
const noStore = res => res.set('Cache-Control', 'no-store')

// The challenge is proof that the password step succeeded; it cannot be used for anything else.
async function challengedUser(req) {
  let payload
  try { payload = verifyToken(req.body.challenge) } catch { payload = null }
  assert(payload?.purpose === 'mfa', 'Your sign-in expired. Enter your username and password again.', 401)
  const user = await User.findById(payload.sub).select(SECRET_FIELDS)
  assert(user && (isPrivileged(user) || user.mfaEnabled) && (user.tokenVersion || 0) === payload.version && !['suspended', 'deleted'].includes(user.status),
    'Your sign-in expired. Enter your username and password again.', 401)
  return user
}

// Accepts a current authenticator code (each code once only).
async function useTotp(user, secretCipher, code) {
  const step = matchTotp(decrypt(secretCipher), code)
  if (step === null) return false
  const claimed = await User.updateOne(
    { _id: user.id, $or: [{ mfaLastStep: { $exists: false } }, { mfaLastStep: null }, { mfaLastStep: { $lt: step } }] },
    { $set: { mfaLastStep: step } })
  return claimed.modifiedCount === 1
}
async function useRecoveryCode(user, code) {
  const claimed = await User.updateOne({ _id: user.id, mfaRecovery: recoveryDigest(code) }, { $pull: { mfaRecovery: recoveryDigest(code) } })
  return claimed.modifiedCount === 1
}
// Wrong codes are limited exactly like wrong passwords. Signed-in callers get 400, not 401, so the
// website does not mistake a mistyped code for an expired session and send it a second time.
async function requireCode(req, user, check) {
  const ok = await guardPassword(req, 'mfa:' + user.id, check)
  if (!ok) securityEvent(req, 'mfa.failed', { result: 'failure', actor: user })
  assert(ok, 'That code is not correct or has already been used. Wait for a new code and try again.', req.user ? 400 : 401)
}
async function requirePassword(req, userId, password) {
  assert(typeof password === 'string' && password && Buffer.byteLength(password) <= 72, 'Enter your password to continue.', 400)
  const current = await User.findById(userId).select('+passwordHash')
  const ok = await guardPassword(req, 'reauth:' + userId, () => current.verifyPassword(password))
  if (!ok) securityEvent(req, 'session.reauth', { result: 'failure', actor: req.user })
  assert(ok, 'Your password is incorrect.', 400)
}

async function startSetup(user) {
  const secret = newSecret()
  await User.updateOne({ _id: user.id }, { $set: { mfaPending: encrypt(secret) } })
  return { secret, otpauthUrl: otpauthUrl(secret, user.adminUsername || user.email) }
}

async function finishSetup(req, res, user) {
  assert(user.mfaPending, 'Start the authenticator setup again.', 409)
  await requireCode(req, user, () => useTotp(user, user.mfaPending, req.body.code))
  const recoveryCodes = newRecoveryCodes()
  const replaced = Boolean(user.mfaEnabled)
  await User.updateOne({ _id: user.id }, {
    $set: { mfaEnabled: true, mfaEnabledAt: new Date(), mfaSecret: user.mfaPending, mfaRecovery: recoveryCodes.map(recoveryDigest) },
    $unset: { mfaPending: 1 },
  })
  user.mfaEnabled = true
  // Sessions that never passed the second step end here.
  await Refresh.deleteMany({ user: user.id, mfa: { $ne: true } })
  await recordAudit({ actor: user, action: replaced ? 'auth.mfa_replaced' : 'auth.mfa_enabled', resource: 'users', resourceId: user.id })
  securityEvent(req, replaced ? 'mfa.replaced' : 'mfa.enrolled', { actor: user })
  const admin = isPrivileged(user)
  sendMailSafely({
    to: user.email,
    subject: `An authenticator app was added to your Garbhika ${admin ? 'admin ' : ''}account`,
    text: `Hi ${user.name},\n\nAn authenticator app was just ${replaced ? 'replaced' : 'added'} for your ${admin ? 'admin ' : ''}sign-in. If this was not you, ${admin ? 'contact your Garbhika administrator' : 'change your password and contact Garbhika support'} immediately.`,
  })
  const session = await issueSession(user, res, { mfa: true })
  rememberDevice(req, res, 'mfa:' + user.id)
  noStore(res).json({ ...session, recoveryCodes })
}

// First sign-in: set up the app using the challenge from the password step.
router.post('/mfa/enroll/start', async (req, res) => {
  const user = await challengedUser(req)
  assert(!user.mfaEnabled, 'An authenticator app is already set up. Enter its current code.', 409)
  noStore(res).json(await startSetup(user))
})
router.post('/mfa/enroll/confirm', async (req, res) => {
  const user = await challengedUser(req)
  assert(!user.mfaEnabled, 'An authenticator app is already set up. Enter its current code.', 409)
  await finishSetup(req, res, user)
})

router.post('/mfa/verify', async (req, res) => {
  const user = await challengedUser(req)
  assert(user.mfaEnabled, 'Set up your authenticator app first.', 409)
  const recovery = clean(req.body.recoveryCode)
  await requireCode(req, user, () => recovery ? useRecoveryCode(user, recovery) : useTotp(user, user.mfaSecret, req.body.code))
  if (recovery) {
    await recordAudit({ actor: user, action: 'auth.mfa_recovery_used', resource: 'users', resourceId: user.id })
    securityEvent(req, 'mfa.recovery_used', { actor: user })
    if (isPrivileged(user)) securityAlert('recovery code used', `A recovery code was used to sign in to ${user.email}.`)
  }
  user.lastLoginAt = new Date()
  await User.updateOne({ _id: user.id }, { $set: { lastLoginAt: user.lastLoginAt } })
  securityEvent(req, isPrivileged(user) ? 'auth.admin_login' : 'auth.login', { actor: user })
  const session = await issueSession(user, res, { mfa: true })
  rememberDevice(req, res, 'mfa:' + user.id)
  noStore(res).json(session)
})

// ---- Signed-in accounts (each person manages only their own) ----
const withSecrets = id => User.findById(id).select(SECRET_FIELDS)

router.get('/mfa/status', requireAuth, async (req, res) => {
  const user = await withSecrets(req.user.id)
  noStore(res).json({ enabled: Boolean(user.mfaEnabled), required: isPrivileged(user) && mfaRequiredByPolicy(), enabledAt: user.mfaEnabledAt || null, recoveryCodesLeft: user.mfaRecovery?.length || 0 })
})
// Add or replace the authenticator. Replacing needs a code from the old one (or a recovery code).
router.post('/mfa/setup', requireAuth, async (req, res) => {
  const user = await withSecrets(req.user.id)
  if (user.mfaEnabled) {
    const recovery = clean(req.body.recoveryCode)
    await requireCode(req, user, () => recovery ? useRecoveryCode(user, recovery) : useTotp(user, user.mfaSecret, req.body.code))
  } else await requirePassword(req, user.id, req.body.password)
  noStore(res).json(await startSetup(user))
})
router.post('/mfa/setup/confirm', requireAuth, async (req, res) => {
  await finishSetup(req, res, await withSecrets(req.user.id))
})
router.post('/mfa/recovery-codes', requireAuth, async (req, res) => {
  const user = await withSecrets(req.user.id)
  assert(user.mfaEnabled, 'Set up your authenticator app first.', 409)
  await requireCode(req, user, () => useTotp(user, user.mfaSecret, req.body.code))
  const recoveryCodes = newRecoveryCodes()
  await User.updateOne({ _id: user.id }, { $set: { mfaRecovery: recoveryCodes.map(recoveryDigest) } })
  await recordAudit({ actor: user, action: 'auth.mfa_recovery_regenerated', resource: 'users', resourceId: user.id })
  securityEvent(req, 'mfa.recovery_regenerated', { actor: user })
  noStore(res).json({ recoveryCodes })
})
router.post('/mfa/disable', requireAuth, async (req, res) => {
  assert(!(isPrivileged(req.user) && mfaRequiredByPolicy()), 'Two-step sign-in is required for administrator accounts and cannot be turned off.', 403)
  const user = await withSecrets(req.user.id)
  assert(user.mfaEnabled, 'Two-step sign-in is already off.', 409)
  const recovery = clean(req.body.recoveryCode)
  await requireCode(req, user, () => recovery ? useRecoveryCode(user, recovery) : useTotp(user, user.mfaSecret, req.body.code))
  await User.updateOne({ _id: user.id }, { $set: { mfaEnabled: false }, $unset: { mfaSecret: 1, mfaPending: 1, mfaRecovery: 1, mfaEnabledAt: 1, mfaLastStep: 1 }, $inc: { tokenVersion: 1 } })
  await Refresh.deleteMany({ user: user.id })
  disconnectUser(user.id)
  await recordAudit({ actor: user, action: 'auth.mfa_disabled', resource: 'users', resourceId: user.id })
  securityEvent(req, 'mfa.disabled', { actor: user })
  sendMailSafely({
    to: user.email,
    subject: 'Two-step sign-in was turned off on your Garbhika account',
    text: `Hi ${user.name},\n\nTwo-step sign-in was just turned off for your account. If this was not you, change your password and contact Garbhika support immediately.`,
  })
  res.json({ message: 'Two-step sign-in is off. Sign in again.' })
})

// Confirm it's you before a sensitive action: an authenticator code if set up, otherwise the password.
router.post('/reauth', requireAuth, async (req, res) => {
  const user = await User.findById(req.user.id).select(SECRET_FIELDS)
  if (user.mfaEnabled) await requireCode(req, user, () => useTotp(user, user.mfaSecret, req.body.code))
  else await requirePassword(req, user.id, req.body.password)
  const at = Date.now(), sid = req.auth.sid
  if (sid) await Refresh.updateMany({ user: user.id, family: sid }, { $set: { authAt: new Date(at) } })
  securityEvent(req, 'session.reauth', { actor: req.user })
  noStore(res).json({ token: signAccessToken(user, { sid, at, mfa: req.auth.mfa === true }) })
})

export default router
