// A sign-up for an address that already has an account is answered exactly like a new one, so the forms cannot
// be used to find out who is registered. Nothing changes on the real account; its owner is told by email.
// The "decoy" record below only remembers enough to make "resend" and "confirm" behave like a real sign-up.
import mongoose from 'mongoose'
import { createHash } from 'node:crypto'
import User from '../models/User.js'
import { sendMail, clientUrl } from './email.js'
import { challengeFor, developmentBypass, DEV_OTP, tooManyCodes } from './verification.js'
import { limitFor } from '../config/limits.js'
import { assert } from '../utils/validation.js'

const HOUR = 60 * 60 * 1000
const CODE_LIFETIME = 10 * 60 * 1000
const NOTICES_PER_HOUR = 3

export const SignupDecoy = mongoose.model('SignupDecoy', new mongoose.Schema({
  account: { type: String, index: true },
  attempts: { type: Number, default: 0 },
  sentAt: Date,
  windowStart: Date,
  sendCount: Number,
  createdAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, index: { expires: 0 } },
}))

// How long the last real email took, so that answers which send nothing take about as long.
let typicalSendMs = 400
const pause = () => new Promise(resolve => setTimeout(resolve, typicalSendMs))

async function tellOwner(email, allowed) {
  if (!allowed) { await pause(); return true }
  const started = Date.now()
  try {
    const sent = await sendMail({
      to: email,
      subject: 'You already have a Garbhika account',
      text: `Someone tried to create a Garbhika account with this email address. You already have one, so nothing was changed.\n\nSign in: ${clientUrl()}/login\nForgot your password: ${clientUrl()}/forgot-password\n\nIf this was not you, you can ignore this email.`,
    })
    typicalSendMs = Math.min(5000, Date.now() - started)
    return sent
  } catch {
    return false
  }
}

export async function answerAsNewSignup(res, { email, password, failedMessage }) {
  await User.hashPassword(password) // the same work as creating an account
  const account = createHash('sha256').update(email).digest('hex')
  const now = new Date()
  const recent = await SignupDecoy.countDocuments({ account, createdAt: { $gt: new Date(+now - HOUR) } })
  const decoy = await SignupDecoy.create({ account, sentAt: now, windowStart: now, sendCount: 1, expiresAt: new Date(+now + HOUR) })
  const body = { verificationRequired: true, challenge: challengeFor({ id: decoy.id, tokenVersion: 0 }), email }
  if (developmentBypass())
    return res.status(201).json({ ...body, devBypassAvailable: true, developmentCode: DEV_OTP, resendAfterSeconds: 60 })
  const notify = email !== (process.env.ADMIN_EMAIL || '').trim().toLowerCase() && recent < NOTICES_PER_HOUR
  if (await tellOwner(email, notify))
    return res.status(201).json({ ...body, devBypassAvailable: false, resendAfterSeconds: 60 })
  await SignupDecoy.updateOne({ _id: decoy.id }, { $unset: { sentAt: 1 }, $inc: { sendCount: -1 } })
  res.status(201).json({ ...body, deliveryFailed: true, devBypassAvailable: false, message: failedMessage })
}

/** "Resend code" on a decoy: the same limits as a real code. Returns null when the id is not a decoy. */
export async function resendDecoy(id) {
  if (!await SignupDecoy.exists({ _id: id })) return null
  const now = new Date(), codes = limitFor('code-send')
  await SignupDecoy.updateOne({ _id: id, windowStart: { $lte: new Date(+now - codes.windowMs) } }, { $set: { windowStart: now, sendCount: 0 } })
  const claimed = await SignupDecoy.findOneAndUpdate(
    { _id: id, sendCount: { $lt: codes.limit }, $or: [{ sentAt: null }, { sentAt: { $lte: new Date(+now - 60000) } }] },
    { $set: { sentAt: now, attempts: 0, expiresAt: new Date(+now + HOUR) }, $inc: { sendCount: 1 } })
  assert(claimed, tooManyCodes(codes), 429, 60)
  if (developmentBypass()) return { devBypassAvailable: true, developmentCode: DEV_OTP, resendAfterSeconds: 60 }
  await pause()
  return { devBypassAvailable: false, resendAfterSeconds: 60 }
}

/** True when a code guess was counted against a decoy that still has a live "code". */
export async function guessDecoy(id) {
  return Boolean(await SignupDecoy.findOneAndUpdate(
    { _id: id, sentAt: { $gt: new Date(Date.now() - CODE_LIFETIME) }, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } }))
}
