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
  passwordOk,
  validEmail,
} from '../utils/validation.js'
import { createResetToken, sha256 } from '../services/tokens.js'
import { sendMail, sendMailSafely, clientUrl } from '../services/email.js'
import {
  challengeFor,
  developmentBypass,
  verified,
  readChallenge,
  issueOtp,
  otpDigest,
} from '../services/verification.js'
import { authoritativeGoogleEmail, googleLoginClientId, verifyGoogleCredential } from '../services/google-login.js'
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
  assert(
    passwordOk(password),
    'Password must be at least 8 characters and no more than 72 UTF-8 bytes.',
  )
  assert(password === req.body.confirmPassword, 'Passwords do not match.')
  assert(
    req.body.acceptTerms === true,
    'Please accept the terms and privacy policy.',
  )
  assert(
    email !== (process.env.ADMIN_EMAIL || '').trim().toLowerCase(),
    'This email cannot be used for customer signup.',
    409,
  )
  assert(
    !(await User.exists({ email })),
    'An account with this email already exists. Sign in or reset your password.',
    409,
  )
  const user = await User.create({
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
  return beginRegistrationVerification(user, res)
})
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
  assert(
    user && (await user.verifyPassword(password)),
    'Incorrect email or password.',
    401,
  )
  await User.updateOne(
    { _id: user.id, tokenVersion: { $exists: false } },
    { $set: { tokenVersion: 0 } },
  )
  assert(!['suspended','deleted'].includes(user.status), 'This account is not active.',403)
  if (!verified(user))
    return res.json({
      verificationRequired: true,
      challenge: challengeFor(user),
      email: user.email,
      devBypassAvailable: developmentBypass(),
    })
  user.lastLoginAt=new Date();await user.save()
  res.json(await issueSession(user,res))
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
  assert(
    user && (await user.verifyPassword(password)),
    'Incorrect username or password.',
    401,
  )
  assert(user.status!=='suspended'&&user.status!=='deleted','This account is not active.',403)
  res.json(await issueSession(user,res))
})
router.post('/verification/resend', async (req, res) => {
  const payload = readChallenge(req.body.challenge)
  const user = await User.findOne({
    _id: payload.sub,
    role: { $in: ['user','mother','expert'] },
    tokenVersion: payload.version,
  })
  assert(
    user && !verified(user),
    'Verification session is no longer valid.',
    400,
  )
  const delivery = await issueOtp(user)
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
    { new: true },
  )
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
    { new: true },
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
    { new: true },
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
  })
  if (user) {
    const { token, hash, expires } = createResetToken()
    await User.updateOne(
      { _id: user.id },
      { $set: { resetTokenHash: hash, resetTokenExpires: expires } },
    )
    try {
      const sent = await sendMail({
        to: email,
        subject: 'Reset your Garbhika password',
        text: `Set a new password within 30 minutes: ${clientUrl()}/reset-password?token=${token}`,
      })
      if (!sent)
        console.warn(
          'Password-reset email unavailable; configure Brevo or SMTP.',
        )
    } catch {
      console.warn(
        'Password-reset delivery failed; please check email configuration.',
      )
    }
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
  assert(
    passwordOk(req.body.password),
    'Password must be at least 8 characters and no more than 72 UTF-8 bytes.',
  )
  const user = await User.findOneAndUpdate(
    {
      role: { $in: ['user','mother','expert'] },
      envManagedAdmin: { $ne: true },
      resetTokenHash: sha256(req.body.token),
      resetTokenExpires: { $gt: new Date() },
    },
    {
      $set: { passwordHash: await User.hashPassword(req.body.password) },
      $unset: { resetTokenHash: 1, resetTokenExpires: 1 },
      $inc: { tokenVersion: 1 },
    },
    { new: true },
  )
  assert(user, 'This reset link is invalid or has expired.')
  sendMailSafely({
    to: user.email,
    subject: 'Your Garbhika password was changed',
    text: `Hi ${user.name},\n\nThe password for your Garbhika account was changed. If you did not make this change, contact Garbhika support immediately.\n\n${clientUrl()}/login`,
  })
  res.json({ message: 'Password updated. Please sign in again.' })
})

export default router
