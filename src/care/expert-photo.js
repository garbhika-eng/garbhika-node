// Expert profile photos: validated upload, sanitised copy, private until the profile is approved and listed.
import { createHash } from 'node:crypto'
import { Router } from 'express'
import sharp from 'sharp'
import User from '../models/User.js'
import AuditLog from '../models/AuditLog.js'
import { requireAdminAccess, requireAuth, requireRole } from '../middleware/auth.js'
import { verified } from '../services/verification.js'
import { assert, clean } from '../utils/validation.js'
import { Expert, ExpertPhoto, Job } from './models.js'
import { uploadPrivate, readPrivate } from './storage.js'
import { encryptBuffer, decryptBuffer } from './security.js'
import { transaction } from './transactions.js'
import { profileCompletion, publicPhotoPath } from './profile-completion.js'
import { alert } from './booking.js'

export const MAX_PHOTO_BYTES = Number(process.env.EXPERT_PHOTO_MAX_BYTES) || 5 * 1024 * 1024
export const MIN_PHOTO_SIDE = 320
const TYPES = {
  'image/jpeg': { format: 'jpeg', extension: /\.jpe?g$/i, matches: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { format: 'png', extension: /\.png$/i, matches: b => b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) },
  'image/webp': { format: 'webp', extension: /\.webp$/i, matches: b => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP' },
}
const INVALID = 'Choose a valid JPG, PNG or WebP photo.'
let encoding = 0

/** Checks the real bytes, then returns a re-encoded copy with no metadata. */
export async function processExpertPhoto({ base64, mime, name } = {}) {
  const type = Object.hasOwn(TYPES, mime) ? TYPES[mime] : null
  assert(type, 'Choose a JPG, PNG or WebP photo.', 415)
  assert(typeof base64 === 'string' && /^[A-Za-z0-9+/]+={0,2}$/.test(base64), INVALID)
  const input = Buffer.from(base64, 'base64')
  assert(input.length <= MAX_PHOTO_BYTES, `The photo must be ${Math.floor(MAX_PHOTO_BYTES / 1024 / 1024)} MB or smaller.`, 413)
  assert(type.matches(input), 'The file content does not match its file type.')
  assert(!clean(name) || type.extension.test(clean(name)), 'The file name does not match its file type.')
  assert(encoding < 2, 'Image processing is busy. Please retry in a moment.', 503)
  encoding++
  try {
    const options = { failOn: 'warning', limitInputPixels: 40_000_000 }
    let meta, output
    try {
      meta = await sharp(input, options).metadata()
      assert(meta.format === type.format && (meta.pages || 1) === 1, INVALID)
    } catch { assert(false, INVALID) }
    assert(Math.min(meta.width, meta.height) >= MIN_PHOTO_SIDE, `Use a photo at least ${MIN_PHOTO_SIDE} pixels wide and tall.`)
    try {
      output = await sharp(input, options).autoOrient().flatten({ background: '#ffffff' })
        .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 86 }).toBuffer({ resolveWithObject: true })
    } catch { assert(false, INVALID) }
    return { buffer: output.data, width: output.info.width, height: output.info.height, sha256: createHash('sha256').update(output.data).digest('hex') }
  } finally { encoding-- }
}

const queueDeletion = (key, session) => Job.updateOne({ key: 'document-delete:expert-photo:' + key },
  { $setOnInsert: { type: 'document-delete', payload: { key, bucket: process.env.AWS_S3_BUCKET }, dueAt: new Date() } },
  { upsert: true, ...(session ? { session } : {}) })

async function removePhotoRecord(photoId, session) {
  const old = await ExpertPhoto.findById(photoId).select('+s3Key').session(session)
  if (!old) return
  await ExpertPhoto.deleteOne({ _id: old._id }, { session })
  if (old.s3Key) await queueDeletion(old.s3Key, session)
}

async function photoBytes(photoId) {
  const photo = await ExpertPhoto.findById(photoId).select('+cipher +s3Key')
  if (!photo) return null
  return photo.s3Key ? readPrivate(photo.s3Key) : decryptBuffer(photo.cipher)
}

const describe = profile => profile.photo?.id
  ? { id: String(profile.photo.id), width: profile.photo.width, height: profile.photo.height, uploadedAt: profile.photo.uploadedAt }
  : null

const router = Router()
const expert = [requireAuth, requireRole('expert')]

router.post('/expert/profile/photo', ...expert, async (req, res) => {
  assert(verified(req.user), 'Verify your email before uploading a photo.', 403)
  assert(req.body.confirmOwnPhoto === true, 'Confirm that this is a photo of you.')
  assert(await Expert.exists({ user: req.user.id }), 'Expert profile not found.', 404)
  const photo = await processExpertPhoto(req.body)
  const s3Key = await uploadPrivate(photo.buffer, 'image/jpeg')
  let profile
  try {
    profile = await transaction(async session => {
      const current = await Expert.findOne({ user: req.user.id }).session(session)
      assert(current, 'Expert profile not found.', 404)
      const previous = current.photo?.id
      const [created] = await ExpertPhoto.create([{ owner: req.user.id, width: photo.width, height: photo.height, size: photo.buffer.length, sha256: photo.sha256, ...(s3Key ? { s3Key } : { cipher: encryptBuffer(photo.buffer) }) }], { session })
      current.photo = { id: created._id, owner: req.user.id, width: photo.width, height: photo.height, uploadedAt: new Date() }
      await current.save({ session })
      // The previous photo is removed only in the same transaction that saves the new one.
      if (previous) await removePhotoRecord(previous, session)
      return current
    })
  } catch (error) {
    if (s3Key) await queueDeletion(s3Key)
    throw error
  }
  await AuditLog.create({ actor: req.user.id, actorEmail: req.user.email, action: 'expert.photo.uploaded', resource: 'care', resourceId: profile.id, details: { width: photo.width, height: photo.height } })
  res.status(201).set('Cache-Control', 'no-store').json({ photo: describe(profile), completion: profileCompletion(profile) })
})

router.get('/expert/profile/photo', ...expert, async (req, res) => {
  const profile = await Expert.findOne({ user: req.user.id })
  const bytes = profile?.photo?.id ? await photoBytes(profile.photo.id) : null
  assert(bytes, 'No profile photo uploaded yet.', 404)
  res.set('Cache-Control', 'no-store').json({ mime: 'image/jpeg', base64: bytes.toString('base64') })
})

// Public copy: only for an approved, active expert with a complete profile.
router.get('/experts/photos/:photoId', async (req, res) => {
  assert(/^[a-f0-9]{24}$/i.test(req.params.photoId), 'Photo not found.', 404)
  const profile = await Expert.findOne({ 'photo.id': req.params.photoId, 'verification.status': 'approved' })
  assert(profile && publicPhotoPath(profile) && profileCompletion(profile).complete
    && await User.exists({ _id: profile.user, status: 'active' }), 'Photo not found.', 404)
  const bytes = await photoBytes(req.params.photoId)
  assert(bytes, 'Photo not found.', 404)
  // The website can be served from another origin than the API.
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=300', 'Cross-Origin-Resource-Policy': 'cross-origin' }).send(bytes)
})

const admin = [requireAuth, requireAdminAccess]
router.get('/admin/experts/:id/photo', ...admin, async (req, res) => {
  const profile = await Expert.findById(req.params.id)
  const bytes = profile?.photo?.id ? await photoBytes(profile.photo.id) : null
  assert(bytes, 'This expert has not uploaded a photo.', 404)
  res.set('Cache-Control', 'no-store').json({ mime: 'image/jpeg', base64: bytes.toString('base64') })
})

// Human review: an administrator can remove a photo that is not of the expert or is unsuitable.
router.delete('/admin/experts/:id/photo', ...admin, async (req, res) => {
  const reason = clean(req.body.reason).slice(0, 1000)
  assert(reason.length >= 3, 'Add a reason so the expert knows what to change.')
  const profile = await transaction(async session => {
    const current = await Expert.findById(req.params.id).session(session)
    assert(current?.photo?.id, 'This expert has not uploaded a photo.', 404)
    const previous = current.photo.id
    current.photo = undefined
    await current.save({ session })
    await removePhotoRecord(previous, session)
    return current
  })
  await AuditLog.create({ actor: req.user.id, actorEmail: req.user.email, action: 'expert.photo.removed', resource: 'care', resourceId: profile.id, details: { reason } })
  await alert(profile.user, 'expert.photo', 'Please upload a new profile photo', reason)
  res.json({ completion: profileCompletion(profile) })
})

export default router
