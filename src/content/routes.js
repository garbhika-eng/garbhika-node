// Blogs, glossary and knowledge base: public reading, and writing for administrators.
import express from 'express'
import AuditLog from '../models/AuditLog.js'
import { requireAuth, requireAdminAccess } from '../middleware/auth.js'
import { assert, clean, escapeRegex } from '../utils/validation.js'
import { processExpertPhoto } from '../care/expert-photo.js'
import { ContentItem, ContentImage, CONTENT_TYPES } from './models.js'
import { STARTER_CONTENT } from './starter.js'
import { limiter } from '../middleware/limits.js'

const router = express.Router()
const admin = [requireAuth, requireAdminAccess]
// Public address of each kind, and the name it is stored under.
export const KINDS = { blog: 'blog', glossary: 'glossary', 'knowledge-base': 'kb' }

const LIST_FIELDS = 'type title slug summary category tags author cover coverAlt order publishedAt updatedAt readMinutes'
const SORT = {
  blog: { publishedAt: -1, _id: -1 },
  glossary: { title: 1 },
  kb: { category: 1, order: 1, title: 1 },
}
const COVER = /^(?:\/garbhika-home\/(?:[a-z0-9-]+\/)*[a-z0-9-]+\.webp|\/api\/content\/images\/[a-f0-9]{24})$/
const OBJECT_ID = /^[a-f0-9]{24}$/i

export const slugify = value => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80).replace(/-+$/g, '')

export const readMinutes = body => Math.max(1, Math.round(String(body || '').trim().split(/\s+/).filter(Boolean).length / 200))

// Text is stored exactly as typed, without control characters. The website never renders it as HTML.
// eslint-disable-next-line no-control-regex -- removing control characters is the point
const plain = value => String(value ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
const line = value => plain(value).replace(/\s+/g, ' ').trim()

function text(value, label, max, { single = true } = {}) {
  assert(value === undefined || value === null || typeof value === 'string', `${label} must be text.`)
  const result = single ? line(value) : plain(value).trim()
  assert(result.length <= max, `${label} can be at most ${max} characters.`)
  return result
}

/** Validates what the editor sent and merges it over the saved item. */
export function readContent(input = {}, current = {}) {
  const pick = key => input[key] === undefined ? current[key] : input[key]
  const type = current.type || input.type
  assert(CONTENT_TYPES.includes(type), 'Choose what you are writing: blog, glossary or knowledge base.')
  const noun = type === 'glossary' ? 'Term' : 'Title'
  const next = {
    type,
    title: text(pick('title'), noun, 140),
    summary: text(pick('summary'), type === 'glossary' ? 'Definition' : 'Summary', 300),
    body: text(pick('body'), 'Text', 40000, { single: false }),
    category: text(pick('category'), 'Category', 60),
    author: text(pick('author'), 'Author', 80),
    cover: text(pick('cover'), 'Cover image', 200),
    coverAlt: text(pick('coverAlt'), 'Image description', 160),
    status: pick('status') || 'draft',
  }
  assert(next.title.length >= 2, `${noun} is required.`)
  assert(['draft', 'published'].includes(next.status), 'Status must be draft or published.')
  assert(!next.cover || COVER.test(next.cover), 'Choose a cover from the photo library or upload one.')

  const tags = pick('tags') ?? []
  assert(Array.isArray(tags) || typeof tags === 'string', 'Tags must be a list.')
  next.tags = [...new Set((Array.isArray(tags) ? tags : tags.split(',')).map(tag => text(tag, 'Each tag', 30)).filter(Boolean))]
  assert(next.tags.length <= 8, 'Use at most 8 tags.')

  const order = Number(pick('order') ?? 0)
  assert(Number.isInteger(order) && order >= 0 && order <= 9999, 'Order must be a whole number from 0 to 9999.')
  next.order = order

  if (next.status === 'published') {
    assert(next.summary, type === 'glossary' ? 'Add a definition before publishing.' : 'Add a short summary before publishing.')
    assert(type === 'glossary' || next.body.length >= 40, 'Write the article before publishing it.')
    assert(type !== 'kb' || next.category, 'Choose a topic before publishing.')
  }
  next.readMinutes = readMinutes(next.body)
  return next
}

async function freeSlug(type, wanted, ignoreId) {
  const base = slugify(wanted) || `${type}-${Date.now().toString(36)}`
  for (let n = 1; n < 100; n++) {
    const slug = n === 1 ? base : `${base}-${n}`
    const taken = await ContentItem.exists({ type, slug, ...(ignoreId ? { _id: { $ne: ignoreId } } : {}) })
    if (!taken) return slug
  }
  return `${base}-${Date.now().toString(36)}`
}

const audit = (req, action, item) => AuditLog.create({
  actor: req.user.id, actorEmail: req.user.email, action, resource: 'content',
  resourceId: item ? String(item._id) : null, details: item ? { type: item.type, title: item.title } : {},
})

const searchFilter = q => {
  if (!q) return {}
  const match = new RegExp(escapeRegex(q), 'i')
  return { $or: [{ title: match }, { summary: match }, { body: match }, { category: match }, { tags: match }] }
}
const query = value => clean(value).slice(0, 80)

const categoriesOf = async filter => (await ContentItem.aggregate([
  { $match: { ...filter, category: { $ne: '' } } },
  { $group: { _id: '$category', count: { $sum: 1 }, order: { $min: '$order' } } },
  { $sort: { order: 1, _id: 1 } },
])).map(row => ({ name: row._id, count: row.count }))

/* ---------- Public ---------- */

router.get('/content/images/:id', async (req, res) => {
  assert(OBJECT_ID.test(req.params.id), 'Image not found.', 404)
  const image = await ContentImage.findById(req.params.id)
  assert(image, 'Image not found.', 404)
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400', 'Cross-Origin-Resource-Policy': 'cross-origin' }).send(image.data)
})

router.get('/content/:kind', async (req, res) => {
  const type = Object.hasOwn(KINDS, req.params.kind) ? KINDS[req.params.kind] : null
  assert(type, 'We could not find that page.', 404)
  const published = { type, status: 'published' }
  const items = await ContentItem.find({ ...published, ...searchFilter(query(req.query.q)) })
    .select(LIST_FIELDS).sort(SORT[type]).collation({ locale: 'en' }).limit(500).lean()
  res.set('Cache-Control', 'no-cache').json({ items, categories: await categoriesOf(published) })
})

router.get('/content/:kind/:slug', async (req, res) => {
  const type = Object.hasOwn(KINDS, req.params.kind) ? KINDS[req.params.kind] : null
  assert(type, 'We could not find that page.', 404)
  const published = { type, status: 'published' }
  const item = await ContentItem.findOne({ ...published, slug: clean(req.params.slug) }).select(`${LIST_FIELDS} body`).lean()
  assert(item, 'This page is not available. It may have been moved or unpublished.', 404)
  const size = type === 'glossary' ? 6 : 3
  const others = { ...published, _id: { $ne: item._id } }
  let related = await ContentItem.find({ ...others, category: item.category }).select(LIST_FIELDS).sort(SORT[type]).limit(size).lean()
  if (type === 'blog' && related.length < size) {
    related = related.concat(await ContentItem.find({ ...others, category: { $ne: item.category } })
      .select(LIST_FIELDS).sort(SORT[type]).limit(size - related.length).lean())
  }
  // Asked again every time, so publishing and unpublishing show at once.
  res.set('Cache-Control', 'no-cache').json({ item, related })
})

const feedbackLimit = limiter('feedback')
router.post('/content/knowledge-base/:slug/feedback', feedbackLimit, async (req, res) => {
  assert(typeof req.body.helpful === 'boolean', 'Tell us whether the article helped.')
  const result = await ContentItem.updateOne(
    { type: 'kb', status: 'published', slug: clean(req.params.slug) },
    { $inc: { [req.body.helpful ? 'helpfulYes' : 'helpfulNo']: 1 } },
    { timestamps: false },
  )
  assert(result.matchedCount, 'This article is not available.', 404)
  res.status(204).end()
})

/* ---------- Administration ---------- */

router.get('/admin/care/content', ...admin, async (req, res) => {
  const type = CONTENT_TYPES.includes(req.query.type) ? req.query.type : 'blog'
  const filter = { type, ...searchFilter(query(req.query.q)) }
  if (['draft', 'published'].includes(req.query.status)) filter.status = req.query.status
  const page = Math.max(1, Math.min(1000, Number.parseInt(req.query.page, 10) || 1)), limit = 20
  const [items, total, categories, totals] = await Promise.all([
    ContentItem.find(filter).select(`${LIST_FIELDS} status helpfulYes helpfulNo`)
      .sort(type === 'blog' ? { updatedAt: -1 } : SORT[type]).collation({ locale: 'en' })
      .skip((page - 1) * limit).limit(limit).lean(),
    ContentItem.countDocuments(filter),
    categoriesOf({ type }),
    ContentItem.aggregate([{ $group: { _id: '$type', count: { $sum: 1 } } }]),
  ])
  res.set('Cache-Control', 'no-store').json({
    items, total, page, limit, categories,
    totals: Object.fromEntries(totals.map(row => [row._id, row.count])),
    starter: STARTER_CONTENT.length,
  })
})

async function findItem(req) {
  assert(OBJECT_ID.test(req.params.id), 'Content not found.', 404)
  const item = await ContentItem.findById(req.params.id)
  assert(item, 'Content not found.', 404)
  return item
}

router.get('/admin/care/content/:id', ...admin, async (req, res) => {
  res.set('Cache-Control', 'no-store').json({ item: await findItem(req) })
})

router.post('/admin/care/content/images', ...admin, async (req, res) => {
  const photo = await processExpertPhoto(req.body || {})
  const image = await ContentImage.create({ data: photo.buffer, width: photo.width, height: photo.height, createdBy: req.user.id })
  res.status(201).json({ url: `/api/content/images/${image.id}`, width: photo.width, height: photo.height })
})

// Adds the articles that are not there yet and publishes them. Existing ones are never overwritten.
router.post('/admin/care/content/starter', ...admin, async (req, res) => {
  const existing = new Set((await ContentItem.find().select('type slug').lean()).map(row => `${row.type}:${row.slug}`))
  const now = Date.now()
  const missing = STARTER_CONTENT.filter(entry => !existing.has(`${entry.type}:${entry.slug}`)).map((entry, index) => ({
    ...readContent({ ...entry, status: 'published' }),
    slug: entry.slug,
    publishedAt: new Date(now - index * 60000),
    createdBy: req.user.id,
    updatedBy: req.user.id,
  }))
  if (missing.length) await ContentItem.insertMany(missing)
  await audit(req, 'content.starter_added')
  res.status(201).json({ added: missing.length })
})

router.post('/admin/care/content', ...admin, async (req, res) => {
  const data = readContent(req.body || {})
  const item = await ContentItem.create({
    ...data,
    slug: await freeSlug(data.type, clean(req.body.slug) || data.title),
    publishedAt: data.status === 'published' ? new Date() : undefined,
    createdBy: req.user.id,
    updatedBy: req.user.id,
  })
  await audit(req, data.status === 'published' ? 'content.published' : 'content.created', item)
  res.status(201).json({ item })
})

router.patch('/admin/care/content/:id', ...admin, async (req, res) => {
  const item = await findItem(req)
  const was = item.status
  const data = readContent(req.body || {}, item.toObject())
  // The address stays the same unless it is changed on purpose, so shared links keep working.
  const wanted = clean(req.body.slug)
  if (wanted && slugify(wanted) !== item.slug) item.slug = await freeSlug(item.type, wanted, item._id)
  item.set(data)
  if (item.status === 'published' && !item.publishedAt) item.publishedAt = new Date()
  item.updatedBy = req.user.id
  await item.save()
  const action = was === item.status ? 'content.updated' : item.status === 'published' ? 'content.published' : 'content.unpublished'
  await audit(req, action, item)
  res.json({ item })
})

router.delete('/admin/care/content/:id', ...admin, async (req, res) => {
  const item = await findItem(req)
  await item.deleteOne()
  await audit(req, 'content.deleted', item)
  res.json({ deleted: true })
})

export default router
