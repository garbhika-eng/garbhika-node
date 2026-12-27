import { Router } from 'express'
import { guardPassword } from '../services/login-throttle.js'
import bcrypt from 'bcryptjs'
import { requireAuth } from '../middleware/auth.js'
import Booking from '../models/Booking.js'
import User from '../models/User.js'
import { Expert, Mother } from '../care/models.js'
import { assert, clean, safeUser } from '../utils/validation.js'
import { assertNewPassword } from '../services/passwords.js'
import { isPrivileged } from '../services/mfa-policy.js'
import { securityEvent } from '../services/security-log.js'
import { disconnectUser } from '../care/realtime.js'
import { Refresh } from '../care/models.js'
import { validateProfile } from '../utils/profile.js'
import { recordAudit } from '../services/audit.js'
import { sendMailSafely, clientUrl } from '../services/email.js'

// Logged-in customer routes. Every query is scoped to req.user, so customers only ever see or change their own data.
const router = Router()
router.use(requireAuth)

router.get('/', (req, res) => res.json({ user: safeUser(req.user) }))

router.patch('/journey', async (req, res) => {
  assert(['user','mother'].includes(req.user.role), 'Customer account required.', 403)
  req.user.profile = validateProfile(req.body)
  await req.user.save()
  res.json({ user: safeUser(req.user) })
})

router.patch('/', async (req, res) => {
  const name = clean(req.body.name)
  assert(
    name.length >= 2 && name.length <= 80,
    'Name must be between 2 and 80 characters.',
  )
  if (req.user.role === 'expert' && name !== req.user.name) {
    assert(
      !(await Expert.exists({ user: req.user.id, 'verification.status': 'approved' })),
      'Your name was checked against your documents, so it cannot be changed here. Email experts@garbhika.com to change it.',
      403,
    )
  }
  // The phone number is optional; only a request that sends it changes it.
  if (req.body.phone !== undefined) {
    const phone = String(req.body.phone).replace(/[\s()-]/g, '')
    assert(!phone || /^\+[1-9]\d{7,14}$/.test(phone), 'Enter the phone number with its country code, for example +91 98765 43210.')
    req.user.notificationPhone = phone
    if (!phone) req.user.set('notificationChannels.whatsapp', false)
    await Mother.updateOne({ user: req.user.id }, { $set: { notificationPhone: phone, ...(phone ? {} : { 'channels.whatsapp': false }) } })
  }
  req.user.name = name
  await req.user.save()
  res.json({ user: safeUser(req.user) })
})

router.post('/password', async (req, res) => {
  assert(
    !req.user.envManagedAdmin,
    'Admin credentials are managed through the server environment.',
    403,
  )
  const current = req.body.currentPassword
  const next = req.body.newPassword
  assert(
    typeof current === 'string' && current.length > 0,
    'Enter your current password.',
  )
  await assertNewPassword(next, { privileged: isPrivileged(req.user), context: [req.user.email, req.user.name] })
  assert(next !== current, 'Choose a password you are not using now.')
  const user = await User.findById(req.user.id).select('+passwordHash')
  assert(
    await guardPassword(req, 'change:' + user.id, () => bcrypt.compare(current, user.passwordHash)),
    'Your current password is incorrect.',
    400,
  )
  user.passwordHash = await User.hashPassword(next)
  user.tokenVersion = (user.tokenVersion || 0) + 1
  user.resetTokenHash = null
  user.resetTokenExpires = null
  await user.save()
  await Refresh.deleteMany({ user: user.id })
  disconnectUser(user.id)
  securityEvent(req, 'auth.password_changed', { actor: user })
  await recordAudit({
    actor: user,
    action: 'auth.password_change',
    resource: 'users',
    resourceId: user.id,
  })
  sendMailSafely({
    to: user.email,
    subject: 'Your Garbhika password was changed',
    text: `Hi ${user.name},\n\nThe password for your Garbhika account was changed. If you did not make this change, contact Garbhika support immediately.\n\n${clientUrl()}/login`,
  })
  res.json({ message: 'Password updated.' })
})

router.get('/bookings', async (req, res) => {
  const bookings = await Booking.find({ user: req.user.id }).sort({
    preferredDate: -1,
  })
  res.json({ bookings })
})

export default router
