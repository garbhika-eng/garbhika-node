// Blogs, glossary and knowledge base: who can write, what the public sees.
import { before, after, test } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import mongoose from 'mongoose'
import jwt from 'jsonwebtoken'
import sharp from 'sharp'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { createApp } from '../src/app.js'
import User from '../src/models/User.js'
import AuditLog from '../src/models/AuditLog.js'
import { ContentItem } from '../src/content/models.js'
import { STARTER_CONTENT } from '../src/content/starter.js'
import { ACCESS_CLAIMS } from '../src/services/tokens.js'

let db, app, admin, mother, reader, writer, ip = 0
const token = u => jwt.sign({ sub: u.id, purpose: 'access', version: u.tokenVersion || 0 }, process.env.JWT_SECRET, { expiresIn: '15m', ...ACCESS_CLAIMS })
const nextIp = () => `10.1.0.${(ip++ % 250) + 1}`
const as = (u, method, path) => request(app)[method]('/api' + path).set('Authorization', 'Bearer ' + token(u)).set('X-Forwarded-For', nextIp())
const open = path => request(app).get('/api' + path).set('X-Forwarded-For', nextIp())
const ok = (res, status = 200) => { assert.equal(res.status, status, JSON.stringify(res.body)); return res.body }
const person = (role, email, extra = {}) => User.create({ name: role + ' person', email, role, passwordHash: 'unused', emailVerified: true, status: 'active', profile: { completed: true }, ...extra })
const post = { type: 'blog', title: 'Sleeping well: a calm evening', summary: 'Small habits for better rest.', body: '## Start early\n\nDim the lights and put the phone away an hour before bed.', category: 'Wellbeing', tags: 'sleep, rest' }

before(async () => {
  process.env.NODE_ENV = 'development'
  process.env.JWT_SECRET = 'content-test-secret-with-32-characters!!'
  process.env.CLIENT_URL = 'http://localhost:5173'
  db = await MongoMemoryReplSet.create({ binary: { version: '7.0.14' }, instanceOpts: [{ args: (process.platform === 'win32' ? [] : ['--nounixsocket']) }], replSet: { count: 1, storageEngine: 'wiredTiger' } })
  await mongoose.connect(db.getUri())
  await Promise.all([User.init(), ContentItem.init()])
  app = createApp()
  admin = await person('admin', 'admin@content.test')
  mother = await person('mother', 'mother@content.test')
  reader = await person('staff', 'reader@content.test', { adminPermissions: ['content.read'] })
  writer = await person('staff', 'writer@content.test', { adminPermissions: ['content.manage'] })
}, { timeout: 180000 })
after(async () => { await mongoose.disconnect(); await db?.stop() })

test('only administrators and permitted staff can write', async () => {
  ok(await request(app).post('/api/admin/care/content').send(post), 401)
  ok(await as(mother, 'post', '/admin/care/content').send(post), 403)
  ok(await as(mother, 'get', '/admin/care/content'), 403)
  ok(await as(reader, 'get', '/admin/care/content'))
  ok(await as(reader, 'post', '/admin/care/content').send(post), 403)
  ok(await as(reader, 'post', '/admin/care/content/starter'), 403)
})

test('a draft stays private until it is published, and can be taken down again', async () => {
  const { item } = ok(await as(writer, 'post', '/admin/care/content').send(post), 201)
  assert.equal(item.slug, 'sleeping-well-a-calm-evening')
  assert.equal(item.status, 'draft')
  assert.deepEqual(item.tags, ['sleep', 'rest'])
  assert.equal(ok(await open('/content/blog')).items.length, 0)
  ok(await open('/content/blog/' + item.slug), 404)

  ok(await as(writer, 'patch', '/admin/care/content/' + item._id).send({ status: 'published' }))
  const list = ok(await open('/content/blog'))
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].body, undefined)
  assert.deepEqual(list.categories, [{ name: 'Wellbeing', count: 1 }])
  const page = ok(await open('/content/blog/' + item.slug))
  assert.match(page.item.body, /Start early/)
  assert.equal(page.item.createdBy, undefined)
  assert.equal((await open('/content/blog/' + item.slug)).headers['cache-control'], 'no-cache')
  assert.equal(ok(await open('/content/blog?q=phone')).items.length, 1)
  assert.equal(ok(await open('/content/blog?q=zzz')).items.length, 0)
  assert.equal(ok(await open('/content/blog?q=' + encodeURIComponent('(.*'))).items.length, 0)

  ok(await as(writer, 'patch', '/admin/care/content/' + item._id).send({ title: 'Sleeping well' }))
  assert.equal((await ContentItem.findById(item._id)).slug, item.slug, 'the address must not change with the title')
  ok(await as(writer, 'patch', '/admin/care/content/' + item._id).send({ status: 'draft' }))
  ok(await open('/content/blog/' + item.slug), 404)
  const second = ok(await as(writer, 'post', '/admin/care/content').send(post), 201).item
  assert.equal(second.slug, 'sleeping-well-a-calm-evening-2')
  ok(await as(writer, 'delete', '/admin/care/content/' + second._id))
  assert.equal(await ContentItem.countDocuments(), 1)
  const actions = (await AuditLog.find({ resource: 'content' }).sort({ createdAt: 1 })).map(row => row.action)
  assert.deepEqual(actions, ['content.created', 'content.published', 'content.updated', 'content.unpublished', 'content.created', 'content.deleted'])
})

test('unfinished or unsafe input is refused', async () => {
  const send = body => as(admin, 'post', '/admin/care/content').send(body)
  ok(await send({ type: 'news', title: 'Hello there' }), 400)
  ok(await send({ type: 'blog', title: '' }), 400)
  ok(await send({ type: 'blog', title: 'No text yet', status: 'published' }), 400)
  ok(await send({ type: 'kb', title: 'No topic', summary: 'A summary.', body: post.body, status: 'published' }), 400)
  ok(await send({ ...post, cover: 'https://elsewhere.example/x.jpg' }), 400)
  ok(await send({ ...post, cover: '/garbhika-home/../../secret.webp' }), 400)
  ok(await send({ ...post, title: { $gt: '' } }), 400)
  ok(await send({ ...post, body: 'x'.repeat(40001) }), 400)
  ok(await open('/content/unknown'), 404)
})

test('a cover image can be uploaded and is served to everyone', async () => {
  const png = await sharp({ create: { width: 1600, height: 1000, channels: 3, background: '#c08' } }).png().toBuffer()
  const upload = body => as(writer, 'post', '/admin/care/content/images').send(body)
  ok(await upload({ mime: 'image/png', name: 'cover.png', base64: Buffer.from('not an image').toString('base64') }), 400)
  ok(await as(mother, 'post', '/admin/care/content/images').send({}), 403)
  ok(await as(reader, 'post', '/admin/care/content/images').send({}), 403)
  const { url } = ok(await upload({ mime: 'image/png', name: 'cover.png', base64: png.toString('base64') }), 201)
  const served = await request(app).get(url)
  assert.equal(served.status, 200)
  assert.equal(served.headers['content-type'], 'image/jpeg')
  assert.equal(served.headers['cross-origin-resource-policy'], 'cross-origin')
  assert.equal((await sharp(served.body).metadata()).width, 1200)
  ok(await as(writer, 'post', '/admin/care/content').send({ ...post, title: 'With a cover', cover: url }), 201)
})

test('starter content is added once and never overwrites edits', async () => {
  await ContentItem.deleteMany({})
  assert.equal(ok(await as(admin, 'post', '/admin/care/content/starter'), 201).added, STARTER_CONTENT.length)
  const count = type => STARTER_CONTENT.filter(x => x.type === type).length
  for (const [kind, type] of [['blog', 'blog'], ['glossary', 'glossary'], ['knowledge-base', 'kb']]) {
    assert.equal(ok(await open('/content/' + kind)).items.length, count(type))
  }
  const terms = ok(await open('/content/glossary')).items.map(x => x.title)
  assert.deepEqual(terms, [...terms].sort((a, b) => a.localeCompare(b, 'en')))
  await ContentItem.updateOne({ type: 'glossary', slug: 'placenta' }, { $set: { summary: 'Edited by the owner.' } })
  assert.equal(ok(await as(admin, 'post', '/admin/care/content/starter'), 201).added, 0)
  assert.equal(ok(await open('/content/glossary/placenta')).item.summary, 'Edited by the owner.')
  const admins = ok(await as(admin, 'get', '/admin/care/content?type=glossary&page=2'))
  assert.equal(admins.total, count('glossary'))
  assert.equal(admins.items.length, 20)
  assert.equal(admins.totals.kb, count('kb'))
})

test('readers can say whether a help article was useful', async () => {
  const send = (slug, body) => request(app).post(`/api/content/knowledge-base/${slug}/feedback`).set('X-Forwarded-For', nextIp()).send(body)
  ok(await send('messages', { helpful: true }), 204)
  ok(await send('messages', { helpful: false }), 204)
  ok(await send('messages', { helpful: 'yes' }), 400)
  ok(await send('nothing-here', { helpful: true }), 404)
  const item = await ContentItem.findOne({ type: 'kb', slug: 'messages' })
  assert.deepEqual([item.helpfulYes, item.helpfulNo], [1, 1])
})

test('the sitemap lists published articles', async () => {
  const realFetch = global.fetch
  global.fetch = async () => Response.json({ paths: ['/', '/blog/'] })
  try {
    const res = await request(app).get('/sitemap.xml')
    assert.equal(res.status, 200)
    assert.match(res.text, /\/knowledge-base\/messages\/<\/loc>/)
    assert.match(res.text, /\/glossary\/placenta\/<\/loc>/)
    assert.match(res.text, /\/blog\/planning-meals-in-pregnancy\/<\/loc>/)
  } finally { global.fetch = realFetch }
})
