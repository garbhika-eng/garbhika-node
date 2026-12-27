import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import { issueSession, rotateSession, clearCookie, hash } from '../care/security.js'
import { Refresh } from '../care/models.js'
import { portalForRole,portalForRequest,readRefreshCookie } from '../care/session-portals.js'
import { sessionUser } from '../care/mother-profile.js'
import User from '../models/User.js'
import { requireAuth, resolveUser } from '../middleware/auth.js'
import {
  assert,
  clean,
  validEmail,
} from '../utils/validation.js'
import { createResetToken, sha256 } from '../services/tokens.js'
import { guardPassword, clearPasswordLocks, rememberDevice } from '../services/login-throttle.js'
import { sendMail, sendMailSafely, clientUrl } from '../services/email.js'
import {
  challengeFor,
  developmentBypass,
  verified,
  readChallenge,
  issueOtp,
  otpDigest,
} from '../services/verification.js'
import { answerAsNewSignup, resendDecoy, guessDecoy } from '../services/signup-decoy.js'
import { authoritativeGoogleEmail, googleLoginClientId, verifyGoogleCredential } from '../services/google-login.js'
import { assertNewPassword, verifyPasswordFor } from '../services/passwords.js'
import { securityEvent, securityAlert } from '../services/security-log.js'
import { disconnectUser } from '../care/realtime.js'
import { ipKeyGenerator } from 'express-rate-limit'
import { limiter, takeQuota } from '../middleware/limits.js'
import { verifyToken } from '../services/tokens.js'
const router = Router()

router.get('/google/config', (_req, res) => {
  res.set('Cache-Control', 'no-store').json({ clientId: googleLoginClientId() })
})

async function beginRegistrationVerification(user, res) {
  const { email } = user
  const challenge = challengeFor(user)
  try {
    const delivery = await issueOtp(user)
    res
      .status(201)
      .json({ verificationRequired: true, challenge, email, ...delivery })
  } catch {
    res.status(201).json({
      verificationRequired: true,
      challenge,
      email,
      deliveryFailed: true,
      devBypassAvailable: developmentBypass(),
      message: 'Account created. Use Resend code to retry email delivery.',
    })
  }
}

router.post('/google', async (req, res) => {
  const origins = (process.env.CLIENT_URL || 'http://localhost:5173').split(',').map(origin => origin.trim())
  assert(origins.includes(req.get('origin')) && req.is('application/json'), 'Origin not allowed.', 403)

  const clientId = googleLoginClientId()
  assert(clientId, 'Google sign-in is currently unavailable. Use your email and password.', 503)
  const claims = await verifyGoogleCredential(req.body.credential, clientId)
  if (req.body.mode === 'signup') {
    assert(req.body.acceptTerms === true, 'Please accept the terms and privacy policy.')
    const email = authoritativeGoogleEmail(claims)
    assert(email, 'Use a verified Gmail or Google Workspace address, or sign up with email and password.')
    assert(email !== (process.env.ADMIN_EMAIL || '').trim().toLowerCase(),
      'This email cannot be used for customer signup.', 409)
    const conflict = 'An account with this email already exists. Sign in to continue.'
    assert(!(await User.exists({ $or: [{ email }, { googleSubject: claims.sub }] })), conflict, 409)
    let user
    try {
      const name = clean(claims.name).slice(0, 80)
      user = await User.create({
        name: name.length >= 2 ? name : 'Garbhika member',
        email,
        passwordHash: await User.hashPassword(randomBytes(32).toString('hex')),
        role: 'mother',
        googleSubject: claims.sub,
        emailVerified: false,
        termsAcceptedAt: new Date(),
        termsVersion: '2026-10-16',
      })
    } catch (error) {
      if (error.code !== 11000) throw error
      assert(false, conflict, 409)
    }
    return beginRegistrationVerification(user, res)
  }
  const eligibleAccount = {
    role: { $in: ['user', 'mother', 'expert'] },
    envManagedAdmin: { $ne: true },
    status: { $nin: ['suspended', 'deleted'] },
    emailVerified: true,
    verificationMethod: { $ne: 'development' },
  }
  let user = await User.findOneAndUpdate(
    { ...eligibleAccount, googleSubject: claims.sub },
    { $set: { lastLoginAt: new Date() } },
    { returnDocument: 'after' },
  )
  const email = authoritativeGoogleEmail(claims)
  if (!user && email) {
    try {
      user = await User.findOneAndUpdate(
        { ...eligibleAccount, email, $or: [{ googleSubject: { $exists: false } }, { googleSubject: claims.sub }] },
        { $set: { googleSubject: claims.sub, lastLoginAt: new Date() } },
        { returnDocument: 'after' },
      )
    } catch (error) {
      if (error.code !== 11000) throw error
    }
  }
  if (!user) {
    const pending = await User.findOne({
      role: 'mother',
      envManagedAdmin: { $ne: true },
      status: 'active',
      emailVerified: false,
      googleSubject: claims.sub,
    })
    if (pending) return res.set('Cache-Control', 'no-store').json({
      verificationRequired: true,
      challenge: challengeFor(pending),
      email: pending.email,
      devBypassAvailable: developmentBypass(),
    })
  }
  assert(user, 'Google sign-in is unavailable for this account. Use your email and password, or create and verify an account first.', 401)
  res.set('Cache-Control', 'no-store').json(await issueSession(user, res))
})

router.post('/register', async (req, res) => {
  const name = clean(req.body.name),
    email = clean(req.body.email).toLowerCase(),
    password = req.body.password
  assert(
    name.length >= 2 && name.length <= 80,
    'Name must be between 2 and 80 characters.',
  )
  assert(validEmail(email), 'Please enter a valid email address.')
  await assertNewPassword(password, { context: [email, name] })
  assert(password === req.body.confirmPassword, 'Passwords do not match.')
  assert(
    req.body.acceptTerms === true,
    'Please accept the terms and privacy policy.',
  )
  // An address that already has an account gets the same answer as a new one (see signup-decoy.js).
  const taken = () => {
    securityEvent(req, 'auth.register', { result: 'denied', details: { reason: 'email already registered' } })
    return answerAsNewSignup(res, { email, password, failedMessage: 'Account created. Use Resend code to retry email delivery.' })
  }
  if (email === (process.env.ADMIN_EMAIL || '').trim().toLowerCase() || await User.exists({ email })) return taken()
  let user
  try {
    user = await User.create({
      name,
      email,
      passwordHash: await User.hashPassword(password),
      role: 'mother',
      emailVerified: false,
      verificationMethod: null,
      termsAcceptedAt: new Date(),
      termsVersion: '2026-10-16',
      marketingOptIn: req.body.marketingOptIn === true,
    })
  } catch (error) {
    if (error.code !== 11000) throw error // two sign-ups for one address at the same moment
    return taken()
  }
  securityEvent(req, 'auth.register', { actor: user })
  return beginRegistrationVerification(user, res)
})

// Records the outcome of a password attempt, including lockouts, then enforces it.
async function passwordStep(req, identity, user, password, { event, message }) {
  let matched
  try {
    matched = await guardPassword(req, identity, () => verifyPasswordFor(user, password))
  } catch (error) {
    if (error.status === 429) {
      securityEvent(req, event, { result: 'locked', actor: user })
      if (identity.startsWith('admin:') && user) securityAlert('administrator sign-in locked', `Repeated wrong passwords locked the admin sign-in for ${user.email}.`)
    }
    throw error
  }
  securityEvent(req, event, { result: matched ? 'success' : 'failure', actor: user || undefined })
  assert(matched, message, 401)
}
router.post('/login', async (req, res) => {
  const email = clean(req.body.email).toLowerCase(),
    password = req.body.password
  assert(
    validEmail(email) &&
      typeof password === 'string' &&
      password.length > 0 &&
      Buffer.byteLength(password) <= 72,
    'Enter a valid email and password.',
  )
  const user = await User.findOne({
    email,
    role: { $in: ['user','mother','expert'] },
    envManagedAdmin: { $ne: true },
  }).select('+passwordHash')
  await passwordStep(req, 'user:' + email, user, password, { event: 'auth.login', message: 'Incorrect email or password.' })
  await User.updateOne(
    { _id: user.id, tokenVersion: { $exists: false } },
    { $set: { tokenVersion: 0 } },
  )
  assert(!['suspended','deleted'].includes(user.status), 'This account is not active.',403)
  if (!verified(user)) {
    rememberDevice(req, res, 'user:' + email)
    return res.json({
      verificationRequired: true,
      challenge: challengeFor(user),
      email: user.email,
      devBypassAvailable: developmentBypass(),
    })
  }
  user.lastLoginAt=new Date();await user.save()
  const session=await issueSession(user,res)
  rememberDevice(req,res,'user:'+email)
  res.json(session)
})
router.post('/admin/login', async (req, res) => {
  const username = clean(req.body.username).toLowerCase(),
    password = req.body.password
  assert(
    username &&
      typeof password === 'string' &&
      password.length > 0 &&
      Buffer.byteLength(password) <= 72,
    'Enter your admin username and password.',
  )
  const user = await User.findOne({
    adminUsername: username,
    role: { $in: ['admin','superadmin','staff'] },
    $or: [{ envManagedAdmin: true }, { role: 'staff', envManagedAdmin: { $ne: true } }],
  }).select('+passwordHash')
  await passwordStep(req, 'admin:' + username, user, password, { event: 'auth.admin_password', message: 'Incorrect username or password.' })
  assert(user.status!=='suspended'&&user.status!=='deleted','This account is not active.',403)
  const session=await issueSession(user,res)
  rememberDevice(req,res,'admin:'+username)
  res.set('Cache-Control','no-store').json(session)
})
// Counted per account (the one named in the signed challenge), so changing address does not reset it.
const resendLimit = limiter('code-resend', {
  keyGenerator: req => {
    try { return String(verifyToken(req.body.challenge).sub) } catch { return ipKeyGenerator(req.ip) }
  },
})
router.post('/verification/resend', resendLimit, async (req, res) => {
  const payload = readChallenge(req.body.challenge)
  const user = await User.findOne({
    _id: payload.sub,
    role: { $in: ['user','mother','expert'] },
    tokenVersion: payload.version,
  })
  const decoy = user ? null : await resendDecoy(payload.sub)
  assert(
    decoy || (user && !verified(user)),
    'Verification session is no longer valid.',
    400,
  )
  const delivery = decoy || await issueOtp(user)
  res.json({
    message: developmentBypass()
      ? 'Development code generated. It expires in 10 minutes.'
      : 'A new code has been sent. It expires in 10 minutes.',
    ...delivery,
  })
})
router.post('/verification/confirm', async (req, res) => {
  const payload = readChallenge(req.body.challenge),
    code = clean(req.body.code)
  assert(/^\d{6}$/.test(code), 'Enter the six-digit email code.')
  const filter = {
    _id: payload.sub,
    role: { $in: ['user','mother','expert'] },
    tokenVersion: payload.version,
    otpExpires: { $gt: new Date() },
    otpAttempts: { $lt: 5 },
  }
  const attempt = await User.findOneAndUpdate(
    filter,
    { $inc: { otpAttempts: 1 } },
    { returnDocument: 'after' },
  )
  if (!attempt) assert(!await guessDecoy(payload.sub), 'Incorrect code. Request a new code after 5 unsuccessful attempts.')
  assert(attempt, 'Code expired or attempt limit reached. Request a new code.')
  const user = await User.findOneAndUpdate(
    {
      ...filter,
      otpAttempts: { $lte: 5 },
      otpHash: otpDigest(payload.sub, code),
    },
    {
      $set: {
        emailVerified: true,
        verificationMethod: developmentBypass() ? 'development' : 'brevo',
      },
      $unset: { otpHash: 1, otpExpires: 1, otpSentAt: 1 },
    },
    { returnDocument: 'after' },
  )
  assert(
    user,
    'Incorrect code. Request a new code after 5 unsuccessful attempts.',
  )
  sendMailSafely({
    to: user.email,
    subject: 'Your Garbhika email is verified',
    text: `Hi ${user.name},\n\nYour Garbhika email address has been verified successfully. You can now sign in and use your account.\n\n${clientUrl()}/login`,
  })
  res.json(await issueSession(user,res))
})
router.post('/verification/development-bypass', async (req, res) => {
  assert(
    developmentBypass(),
    'This action is available only in development.',
    404,
  )
  const payload = readChallenge(req.body.challenge)
  const user = await User.findOneAndUpdate(
    {
      _id: payload.sub,
      role: { $in: ['user','mother','expert'] },
      tokenVersion: payload.version,
      emailVerified: false,
    },
    {
      $set: { emailVerified: true, verificationMethod: 'development' },
      $unset: { otpHash: 1, otpExpires: 1, otpSentAt: 1 },
    },
    { returnDocument: 'after' },
  )
  assert(user, 'Verification session is no longer valid.')
  res.json(await issueSession(user,res))
})
router.post('/refresh', async (req,res) => {
 const origin=req.get('origin');const allowed=(process.env.CLIENT_URL||'http://localhost:5173').split(',').map(s=>s.trim())
 assert(!origin||allowed.includes(origin),'Origin not allowed.',403)
 res.json(await rotateSession(req,res))
})
router.get('/me', requireAuth, async (req, res) =>
  res.set('Cache-Control', 'no-store').json({ user: await sessionUser(req.user) }),
)
router.post('/logout', async (req, res) => {
  const origin=req.get('origin'),allowed=(process.env.CLIENT_URL||'http://localhost:5173').split(',').map(s=>s.trim())
  assert(!origin||allowed.includes(origin),'Origin not allowed.',403)
  const account=await resolveUser(req).catch(()=>null)
  const portal=account?portalForRole(account.role):portalForRequest(req)
  let userId=account?.id
  if (!userId) {
    const raw=readRefreshCookie(req,portal)
    const session=raw?await Refresh.findOne({hash:hash(raw),portal}):null
    userId = session?.user
  }
  if (userId) {
    await User.updateOne({ _id: userId }, { $inc: { tokenVersion: 1 } })
    await Refresh.deleteMany({ user: userId })
    disconnectUser(userId)
    securityEvent(req, 'auth.logout', { actor: account || { id: userId } })
  }
  clearCookie(res,portal)
  res.json({ message: 'Signed out on all devices.' })
})
router.post('/forgot-password', async (req, res) => {
  const email = clean(req.body.email).toLowerCase()
  assert(validEmail(email), 'Enter a valid email address.')
  const user = await User.findOne({
    email,
    role: { $in: ['user','mother','expert'] },
    envManagedAdmin: { $ne: true },
  }).select('+resetTokenExpires')
  // A link lives for 30 minutes; do not send another within a minute of the last one.
  const justSent = user?.resetTokenExpires && +user.resetTokenExpires - Date.now() > 29 * 60 * 1000
  // Over the account's quota nothing is sent, and the answer stays the same.
  if (user && !justSent && await takeQuota('forgot-password-account', String(user.id))) {
    const { token, hash, expires } = createResetToken()
    await User.updateOne(
      { _id: user.id },
      { $set: { resetTokenHash: hash, resetTokenExpires: expires } },
    )
    // Not awaited: a slower reply for real accounts would reveal which emails are registered.
    sendMail({
      to: email,
      subject: 'Reset your Garbhika password',
      text: `Set a new password within 30 minutes: ${clientUrl()}/reset-password?token=${token}`,
    }).then(sent => {
      if (!sent) console.warn('Password-reset email unavailable; configure Brevo or SMTP.')
    }).catch(() => console.warn('Password-reset delivery failed; please check email configuration.'))
    securityEvent(req, 'auth.password_reset_requested', { actor: user })
  }
  res.json({
    message: 'If an account exists for that email, a reset link has been sent.',
  })
})
router.post('/reset-password', async (req, res) => {
  assert(
    /^[a-f0-9]{64}$/.test(clean(req.body.token)),
    'This reset link is invalid or has expired.',
  )
  const link = {
    role: { $in: ['user','mother','expert'] },
    envManagedAdmin: { $ne: true },
    resetTokenHash: sha256(req.body.token),
    resetTokenExpires: { $gt: new Date() },
  }
  // Checked before the link is used up, so a rejected password can simply be replaced.
  const owner = await User.findOne(link).select('name email')
  assert(owner, 'This reset link is invalid or has expired.')
  await assertNewPassword(req.body.password, { context: [owner.email, owner.name] })
  const user = await User.findOneAndUpdate(
    link,
    {
      $set: { passwordHash: await User.hashPassword(req.body.password) },
      $unset: { resetTokenHash: 1, resetTokenExpires: 1 },
      $inc: { tokenVersion: 1 },
    },
    { returnDocument: 'after' },
  )
  assert(user, 'This reset link is invalid or has expired.')
  await clearPasswordLocks('user:' + user.email, 'change:' + user.id)
  await Refresh.deleteMany({ user: user.id })
  disconnectUser(user.id)
  securityEvent(req, 'auth.password_reset', { actor: user })
  sendMailSafely({
    to: user.email,
    subject: 'Your Garbhika password was changed',
    text: `Hi ${user.name},\n\nThe password for your Garbhika account was changed. If you did not make this change, contact Garbhika support immediately.\n\n${clientUrl()}/login`,
  })
  res.json({ message: 'Password updated. Please sign in again.' })
})

export default router
