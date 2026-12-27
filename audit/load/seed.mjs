// Fills an isolated load-test database with realistic volume and writes the ids the k6 scripts need.
// Never point this at a real database: it refuses any database whose name is not "garbhika_load".
import { writeFileSync } from 'node:fs'
import mongoose from 'mongoose'
import { completeFields } from '../../test/complete-profile.js'

const uri = process.env.MONGODB_URI
if (!uri || new URL(uri).pathname !== '/garbhika_load') throw new Error('Set MONGODB_URI to an isolated database named garbhika_load.')
await mongoose.connect(uri)
await mongoose.connection.dropDatabase()
const M = await import('../../src/care/models.js')
const { default: User } = await import('../../src/models/User.js')
const { default: Booking } = await import('../../src/models/Booking.js')
const { ContentItem } = await import('../../src/content/models.js')
const { encrypt } = await import('../../src/care/security.js')
await Promise.all(Object.values(mongoose.models).map(model => model.init()))

const MOTHERS = Number(process.env.LOAD_MOTHERS || 3000), EXPERTS = Number(process.env.LOAD_EXPERTS || 100), PER_EXPERT = Number(process.env.LOAD_BOOKINGS_PER_EXPERT || 200)
const PASSWORD = 'Load-Lantern-4821', passwordHash = await User.hashPassword(PASSWORD)
const DAY = 86400000, id = () => new mongoose.Types.ObjectId()
const dateKey = at => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(at)
const chunks = async (model, rows) => { for (let i = 0; i < rows.length; i += 2000) await model.collection.insertMany(rows.slice(i, i + 2000)) }
const account = (role, i) => ({ _id: id(), name: `Load ${role} ${i}`, email: `${role}${i}@load.test`, role, passwordHash, emailVerified: true, verificationMethod: 'admin', status: 'active', tokenVersion: 0, profile: { completed: true }, createdAt: new Date(Date.now() - i * 60000), updatedAt: new Date() })
const mothers = Array.from({ length: MOTHERS }, (_, i) => account('mother', i)), experts = Array.from({ length: EXPERTS }, (_, i) => account('expert', i))
await chunks(User, [...mothers, ...experts])
await M.Mother.insertMany(mothers.map((u, i) => ({ user: u._id, coach: experts[i % EXPERTS]._id, consents: { terms: true, privacy: true, shareMedical: true }, credits: 100000, plan: 'village' })))
await M.Expert.insertMany(experts.map(u => ({ ...completeFields(String(u._id), { serviceTypes: ['nutrition'] }), accepting: true, verification: { status: 'approved', documents: [] }, googleCipher: encrypt({ calendarId: 'load-calendar', accessToken: 'load', expiresAt: Date.now() + 30 * DAY }) })))
await M.Availability.insertMany(experts.map(u => ({ expert: u._id, weekly: Array.from({ length: 7 }, (_, dow) => ({ dow, start: '00:00', end: '23:59' })), minNoticeH: 0, maxPerDay: 40, windowDays: 60 })))
const services = experts.map((u, i) => ({ _id: id(), expert: u._id, type: 'nutrition', title: `Nutrition session ${i}`, durationMin: 45, priceInr: 900, active: true }))
await M.Service.insertMany(services)
// Past sessions (completed) and upcoming ones (confirmed), never two in the same slot of one expert.
const bookings = []
experts.forEach((expert, e) => {
  for (let i = 0; i < PER_EXPERT; i++) {
    const past = i < PER_EXPERT * 0.85, offset = past ? -(i + 1) : (i - PER_EXPERT * 0.85 + 2)
    const day = Math.floor(Math.abs(offset) / 4) * Math.sign(offset), slot = Math.abs(offset) % 4
    const start = new Date(Math.floor((Date.now() + day * DAY) / DAY) * DAY + (4 + slot * 2) * 3600000)
    const mother = mothers[(e * PER_EXPERT + i) % MOTHERS]
    bookings.push({ mother: mother._id, user: mother._id, expert: expert._id, service: services[e]._id, mode: 'instant', name: mother.name, email: mother.email, startAt: start, endAt: new Date(+start + 2700000), durationMin: 45,
      preferredDate: start, dateKey: dateKey(start), timeSlot: `${10 + slot}:00-${e}-${i}`, expertKey: String(expert._id), expertId: String(expert._id), status: past ? 'completed' : 'confirmed', payment: { kind: 'credit' }, createdAt: new Date(+start - 3 * DAY), updatedAt: new Date() })
  }
})
await chunks(Booking, bookings)
await chunks(M.Notification, mothers.flatMap(u => Array.from({ length: 4 }, (_, i) => ({ user: u._id, type: 'load', title: `Notice ${i}`, body: 'A short notification body.', createdAt: new Date(Date.now() - i * DAY) }))))
await chunks(M.Journal, mothers.slice(0, 1500).flatMap(u => Array.from({ length: 10 }, (_, i) => ({ mother: u._id, date: dateKey(new Date(Date.now() - (i + 1) * DAY)), mood: 3, shared: false, symptoms: [], noteCipher: encrypt('Slept well and felt fine today.'), createdAt: new Date() }))))
await ContentItem.insertMany(['blog', 'glossary', 'kb'].flatMap(type => Array.from({ length: 40 }, (_, i) => ({ type, title: `${type} article ${i}`, slug: `${type}-article-${i}`, summary: 'A summary of the article for the list page.', body: 'Paragraph of helpful text. '.repeat(150), category: 'Nutrition', status: 'published', publishedAt: new Date(Date.now() - i * DAY) }))))
writeFileSync(process.env.LOAD_FIXTURE || 'load-fixture.json', JSON.stringify({ password: PASSWORD, mothers: mothers.map(u => String(u._id)), emails: mothers.slice(0, 500).map(u => u.email), experts: experts.map((u, i) => ({ id: String(u._id), service: String(services[i]._id) })) }))
console.log(`Seeded ${mothers.length} mothers, ${experts.length} experts, ${bookings.length} bookings.`)
await mongoose.disconnect()
