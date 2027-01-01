// Expert photo and profile completeness. Uses the real app and image library with an
// in-memory stand-in for the database, so no MongoDB server is needed.
import { test, beforeEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import mongoose from 'mongoose'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import sharp from 'sharp'
import { createApp } from '../src/app.js'
import User from '../src/models/User.js'
import AuditLog from '../src/models/AuditLog.js'
import { Availability, Expert, ExpertPhoto, Job, Notification, Service } from '../src/care/models.js'
import { profileCompletion } from '../src/care/profile-completion.js'
import { processExpertPhoto, MAX_PHOTO_BYTES } from '../src/care/expert-photo.js'
import { slotsFor } from '../src/care/booking.js'
import { encrypt } from '../src/care/security.js'
import { completeFields } from './complete-profile.js'
import { ACCESS_CLAIMS } from '../src/services/tokens.js'
// These tests cover the Google features, which are off unless switched on.
process.env.GOOGLE_ENABLED = 'true'

process.env.JWT_SECRET = 'expert-photo-test-key-at-least-32-characters'
delete process.env.AWS_S3_BUCKET

const ids = { expert: '1'.repeat(24), other: '2'.repeat(24), mother: '3'.repeat(24), admin: '5'.repeat(24), profile: '6'.repeat(24), otherProfile: '7'.repeat(24) }
const db = { users: new Map(), profiles: new Map(), photos: new Map(), audit: [], next: 100 }
const q = value => ({ select: () => q(value), session: () => q(value), lean: () => q(value), sort: () => q(value), then: (ok, bad) => Promise.resolve(value).then(ok, bad) })

function doc(data) {
  return Object.assign(data, {
    id: data._id,
    toObject() { const { toObject, toJSON, save, id, ...plain } = this; return plain },
    toJSON() { const { toObject, toJSON, save, googleCipher, ...plain } = this; return plain },
    async save() { return this },
    markModified() {},
  })
}
const user = (id, role, extra = {}) => ({ id, _id: id, role, name: role, email: `${role}@example.test`, status: 'active', emailVerified: true, tokenVersion: 0, ...extra })
const matches = (p, query = {}) => Object.entries(query).every(([key, want]) => {
  if (key === 'user') return p.user === String(want)
  if (key === 'photo.id') return String(p.photo?.id) === String(want)
  if (key === 'verification.status') return p.verification.status === want
  if (key === 'accepting') return p.accepting === want
  return true
})

mock.method(User, 'findById', id => q(db.users.get(String(id)) || null))
mock.method(User, 'exists', query => q(db.users.get(String(query._id))?.status === query.status ? { _id: query._id } : null))
mock.method(Expert, 'findOne', query => q([...db.profiles.values()].find(p => matches(p, query)) || null))
mock.method(Expert, 'findById', id => q(db.profiles.get(String(id)) || null))
mock.method(Expert, 'exists', query => q([...db.profiles.values()].find(p => matches(p, query)) || null))
mock.method(ExpertPhoto, 'create', async ([data]) => { const _id = String(db.next++).padStart(24, 'a'); db.photos.set(_id, { _id, ...data }); return [{ _id }] })
mock.method(ExpertPhoto, 'findById', id => q(db.photos.get(String(id)) || null))
mock.method(ExpertPhoto, 'deleteOne', async query => { db.photos.delete(String(query._id)); return { deletedCount: 1 } })
mock.method(Job, 'updateOne', async () => ({}))
mock.method(AuditLog, 'create', async entry => { db.audit.push(entry); return entry })
mock.method(Notification, 'create', async () => ({ id: 'n1' }))
mock.method(mongoose, 'startSession', async () => ({ withTransaction: fn => fn(), endSession: async () => {} }))

beforeEach(() => {
  db.photos.clear(); db.audit = []; db.users.clear(); db.profiles.clear()
  db.users.set(ids.expert, user(ids.expert, 'expert', { status: 'pending' }))
  db.users.set(ids.other, user(ids.other, 'expert', { status: 'pending' }))
  db.users.set(ids.mother, user(ids.mother, 'mother'))
  db.users.set(ids.admin, user(ids.admin, 'admin'))
  const draft = (_id, owner) => doc({ _id, ...completeFields(owner), photo: undefined, accepting: false, verification: { status: 'draft', documentPolicyVersion: 3, documents: [] } })
  db.profiles.set(ids.profile, draft(ids.profile, ids.expert))
  db.profiles.set(ids.otherProfile, draft(ids.otherProfile, ids.other))
})

const app = createApp()
const bearer = id => 'Bearer ' + jwt.sign({ sub: id, purpose: 'access', version: 0 }, process.env.JWT_SECRET, ACCESS_CLAIMS)
const call = (id, method, path) => { const r = request(app)[method]('/api' + path); return id ? r.set('Authorization', bearer(id)) : r }
const mine = () => db.profiles.get(ids.profile)
const image = async (format = 'jpeg', width = 640, height = 640) => sharp({ create: { width, height, channels: 3, background: '#7a3b5d' } })[format]().toBuffer()
const payload = (buffer, mime = 'image/jpeg', name = 'me.jpg') => ({ base64: buffer.toString('base64'), mime, name, confirmOwnPhoto: true })
const upload = async (id = ids.expert, body) => call(id, 'post', '/expert/profile/photo').send(body || payload(await image()))

test('completion lists exactly what is missing', () => {
  const full = completeFields(ids.expert)
  assert.deepEqual(profileCompletion(full), { complete: true, missing: [] }) // includes 0 years of experience
  const keys = change => profileCompletion({ ...full, ...change }).missing.map(item => item.key)
  assert.deepEqual(keys({ photo: undefined }), ['photo'])
  assert.deepEqual(keys({ photo: undefined, photoUrl: 'https://example.test/default-avatar.png' }), ['photo'])
  assert.deepEqual(keys({ photo: { id: 'x', owner: ids.other } }), ['photo'])
  assert.deepEqual(keys({ headline: '   ' }), ['headline'])
  assert.deepEqual(keys({ bio: '' }), ['bio'])
  assert.deepEqual(keys({ city: ' ' }), ['city'])
  assert.deepEqual(keys({ languages: [' '] }), ['languages'])
  assert.deepEqual(keys({ serviceTypes: [] }), ['serviceTypes'])
  assert.deepEqual(keys({ serviceTypes: ['astrology'] }), ['serviceTypes'])
  assert.deepEqual(keys({ registration: 'R1' }), ['registration'])
  for (const yearsExp of [undefined, null, -1, 1.5]) assert.deepEqual(keys({ yearsExp }), ['yearsExp'])
})

test('accepts JPEG, PNG and WebP, applies orientation and removes metadata', async () => {
  for (const [format, mime, name] of [['jpeg', 'image/jpeg', 'a.jpg'], ['png', 'image/png', 'a.png'], ['webp', 'image/webp', 'a.webp']]) {
    const out = await processExpertPhoto({ base64: (await image(format)).toString('base64'), mime, name })
    assert.equal((await sharp(out.buffer).metadata()).format, 'jpeg')
  }
  const rotated = await sharp(await image('jpeg', 900, 600)).withMetadata({ orientation: 6 }).jpeg().toBuffer()
  const out = await processExpertPhoto({ base64: rotated.toString('base64'), mime: 'image/jpeg', name: 'a.jpg' })
  assert.deepEqual([out.width, out.height], [600, 900])
  const meta = await sharp(out.buffer).metadata()
  assert.equal(meta.exif, undefined)
  assert.equal(meta.orientation, undefined)
})

test('rejects unsafe or unsuitable files', async () => {
  const jpeg = await image()
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="640"/>')
  const cases = [
    [payload(svg, 'image/svg+xml', 'a.svg'), 415],
    [payload(await image('png'), 'image/jpeg', 'a.jpg'), 400],          // type mismatch
    [payload(svg, 'image/png', 'a.png'), 400],                          // SVG labelled as PNG
    [payload(jpeg, 'image/jpeg', 'a.png'), 400],                        // name mismatch
    [payload(Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5])), 400],     // header only
    [payload(jpeg.subarray(0, jpeg.length / 2)), 400],                  // truncated
    [payload(await image('jpeg', 200, 640)), 400],                      // too small
    [payload(Buffer.concat([jpeg, Buffer.alloc(MAX_PHOTO_BYTES)])), 413],
    [{ base64: 'not base64!', mime: 'image/jpeg' }, 400],
  ]
  for (const [body, status] of cases) await assert.rejects(processExpertPhoto(body), error => error.status === status, `${body.mime} ${body.name} should be ${status}`)
})

test('only the signed-in expert with a verified email can upload, and only to their own profile', async () => {
  assert.equal((await upload(null)).status, 401)
  assert.equal((await upload(ids.mother)).status, 403)
  db.users.get(ids.expert).emailVerified = false
  assert.equal((await upload()).status, 403)
  db.users.get(ids.expert).emailVerified = true
  assert.equal((await call(ids.expert, 'post', '/expert/profile/photo').send({ ...payload(await image()), confirmOwnPhoto: false })).status, 400)
  const saved = await upload()
  assert.equal(saved.status, 201, JSON.stringify(saved.body))
  assert.equal(saved.body.completion.complete, true)
  assert.equal(mine().photo.owner, ids.expert)
  assert.equal(db.profiles.get(ids.otherProfile).photo, undefined)
  // Another expert's preview never returns this photo.
  assert.equal((await call(ids.other, 'get', '/expert/profile/photo')).status, 404)
  assert.equal((await call(ids.expert, 'get', '/expert/profile/photo')).body.mime, 'image/jpeg')
  assert.equal((await call(ids.mother, 'get', '/expert/profile/photo')).status, 403)
})

test('a failed replacement keeps the previous photo; a good one removes it', async t => {
  await upload()
  const first = mine().photo.id
  assert.equal((await upload(ids.expert, payload(Buffer.from('broken'), 'image/jpeg'))).status, 400)
  assert.equal(mine().photo.id, first)
  t.mock.method(ExpertPhoto, 'create', async () => { throw new Error('storage down') })
  assert.equal((await upload()).status, 500)
  assert.equal(mine().photo.id, first)
  assert.ok(db.photos.has(first))
  t.mock.restoreAll()
  mock.method(ExpertPhoto, 'create', async ([data]) => { const _id = String(db.next++).padStart(24, 'a'); db.photos.set(_id, { _id, ...data }); return [{ _id }] })
  assert.equal((await upload()).status, 201)
  assert.notEqual(mine().photo.id, first)
  assert.equal(db.photos.size, 1)
})

test('the photo is private until the profile is approved, complete and active', async () => {
  await upload()
  const path = '/experts/photos/' + mine().photo.id
  assert.equal((await call(null, 'get', path)).status, 404)
  mine().verification.status = 'approved'
  assert.equal((await call(null, 'get', path)).status, 404) // account still pending
  db.users.get(ids.expert).status = 'active'
  const shown = await call(null, 'get', path)
  assert.equal(shown.status, 200)
  assert.equal(shown.headers['content-type'], 'image/jpeg')
  assert.equal(shown.headers['cross-origin-resource-policy'], 'cross-origin')
  mine().bio = ''
  assert.equal((await call(null, 'get', path)).status, 404)
})

test('profile updates ignore photo links and cannot blank required details after approval', async () => {
  const draft = await call(ids.expert, 'put', '/expert/profile').send({ photoUrl: 'https://example.test/someone-else.jpg', city: '' })
  assert.equal(draft.status, 200, JSON.stringify(draft.body)) // drafts may be incomplete
  assert.equal(mine().photoUrl, undefined)
  assert.deepEqual(draft.body.completion.missing.map(item => item.key), ['photo', 'city'])
  Object.assign(mine(), { city: 'Pune' }); mine().verification = { status: 'approved' }
  db.users.get(ids.expert).status = 'active'
  const blanked = await call(ids.expert, 'put', '/expert/profile').send({ bio: ' ' })
  assert.equal(blanked.status, 422)
  assert.equal(blanked.body.missing[0].key, 'bio')
  assert.equal((await call(ids.expert, 'put', '/expert/profile').send({ serviceTypes: ['yoga'] })).status, 403)
  assert.equal((await call(ids.expert, 'put', '/expert/profile').send({ accepting: true })).status, 422) // no photo
})

test('submission and approval are refused without a photo, even when called directly', async () => {
  mine().verification.documents = [{ kind: 'identity' }, { kind: 'degree' }, { kind: 'service_qualification', serviceType: 'guidance' }].map(d => ({ ...d, status: 'verified' }))
  const submit = await call(ids.expert, 'post', '/expert/profile/application/submit').send({})
  assert.equal(submit.status, 422)
  assert.deepEqual(submit.body.missing.map(item => item.key), ['photo'])
  assert.equal(mine().verification.status, 'draft')
  mine().verification.status = 'pending'
  Object.defineProperty(mine().verification, 'toObject', { value() { return { ...this } } })
  const approve = await call(ids.admin, 'patch', '/admin/experts/' + ids.profile + '/verification').send({ status: 'approved', checks: [true, true, true, true, true] })
  assert.equal(approve.status, 422)
  assert.equal(approve.body.missing[0].key, 'photo')
  assert.equal(mine().verification.status, 'pending')
})

test('an administrator can remove an unsuitable photo, which makes the profile incomplete', async () => {
  await upload()
  const path = '/admin/experts/' + ids.profile + '/photo'
  assert.equal((await call(ids.expert, 'delete', path).send({ reason: 'not mine' })).status, 403)
  assert.equal((await call(ids.admin, 'delete', path).send({})).status, 400)
  assert.equal((await call(ids.admin, 'get', path)).status, 200)
  const removed = await call(ids.admin, 'delete', path).send({ reason: 'This is a logo, not a photo of you.' })
  assert.equal(removed.status, 200, JSON.stringify(removed.body))
  assert.equal(removed.body.completion.complete, false)
  assert.equal(mine().photo, undefined)
  assert.equal(db.photos.size, 0)
  assert.equal(db.audit.at(-1).action, 'expert.photo.removed')
})

test('no new slots are offered for an approved expert until the photo is uploaded', async t => {
  Object.assign(mine(), { accepting: true, googleCipher: encrypt({ calendarId: 'test' }), verification: { status: 'approved' } })
  db.users.get(ids.expert).status = 'active'
  t.mock.method(Service, 'findOne', async () => ({ _id: 's', durationMin: 30 }))
  t.mock.method(Availability, 'findOne', async () => ({ allowInstant: true, bufferMin: 0, minNoticeH: 0, windowDays: 1, maxPerDay: 1, weekly: [], overrides: [] }))
  const before = t.mock.method(User, 'exists')
  assert.deepEqual(await slotsFor(ids.expert, 's', '2030-01-01', '2030-01-02'), [])
  assert.equal(before.mock.callCount(), 0) // stopped at the profile check, before the account check
})
