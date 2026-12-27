// Black-box checks against every API route. Writes audit-reports/results/api-matrix.json.
//   node audit/api/run.mjs
import { writeFileSync, mkdirSync } from 'node:fs'
import request from 'supertest'
import { createWorld, fill, quiet } from './world.mjs'
import { startProfiling, writeQueryPlans } from './query-plans.mjs'

const say = text => process.stdout.write(text + '\n')
quiet()
const world = await createWorld()
const { routes } = await import('./routes.mjs')
const { app, users, ids, token, reset, mongoose } = world
const results = [], timings = {}, accepted = []
if (process.env.AUDIT_PROFILE) {
  await startProfiling(mongoose)
  await (await import('../../src/care/jobs.js')).tickJobs()
}
let serial = 0
const ip = () => `10.${(++serial >> 16) & 255}.${(serial >> 8) & 255}.${serial & 255}`
const LEAK = /node_modules|\/tmp\/|\/home\/|\bat [A-Za-z_.<>]+ \(|mongodb(\+srv)?:\/\/|passwordHash|mfaSecret|mfaRecovery|resetTokenHash|otpHash|HEALTH_DATA_KEY|JWT_SECRET/

async function send(method, path, { as, body, raw, type, query, headers } = {}) {
  await reset()
  let r = request(app)[method](path).set('X-Forwarded-For', ip()).set('Origin', 'http://localhost:5173').timeout(15000)
  if (as) r = r.set('Authorization', 'Bearer ' + token(as))
  if (headers) r = r.set(headers)
  if (query) r = r.query(query)
  const started = process.hrtime.bigint()
  try {
    const res = raw !== undefined ? await r.set('Content-Type', type || 'application/json').send(raw) : body !== undefined && method !== 'get' ? await r.send(body) : await r
    const ms = Number(process.hrtime.bigint() - started) / 1e6
    return { status: res.status, body: res.body, text: res.text || (Buffer.isBuffer(res.body) ? res.body.toString('latin1').slice(0, 2000) : ''), headers: res.headers, ms }
  } catch (error) { return { status: 0, text: error.message, body: {}, headers: {}, ms: 0 } }
}
function record(route, check, res, pass, detail) {
  results.push({ method: route.method.toUpperCase(), path: route.path, check, status: res.status, pass, ...(pass ? {} : { detail: detail || String(res.text).slice(0, 200) }) })
  return pass
}
const clean = res => !LEAK.test(res.text || '')
const survives = (route, check, res, allowed) => record(route, check, res, res.status > 0 && res.status !== 500 && clean(res) && (!allowed || allowed.includes(res.status)), res.status === 500 ? 'server error' : !clean(res) ? 'response leaks internals' : `unexpected status ${res.status}`)

// Field names read by any handler, so wrong types reach the code that uses them.
const FIELDS = '_id acceptTerms acceptedTerms accepting accountLast accountName active adminReason allowInstant allowRequests attachments attendance audience babyDob bio body bookmarks bufferMin cancel capacity challenge channels checks city closed code commissionPct completed confirm confirmOwnPhoto confirmPassword consents credential currentPassword customerId date dateKey documents dueDate durationMin email end endAt endpoint expert expertName expiresAt firstPregnancy fraction groups headline helpful id ifsc intakeCipher interests introCallDone isCoach keys language languages lmpDate marketingOptIn maxPerDay medical meeting message minNoticeH mode mood mother name newPassword note overrides password payment payoutId permissions phone plan preferredDate priceInr proposals reason recoveryCode registration request rescheduled reviewAttested safetyOnCall save service serviceId serviceTypes shared slots slug stage stars start startAt state status symptoms templateId text title token topic type user username utr weekly windowDays yearsExp kind base64 mime photo url q page limit'.split(' ')
const every = value => Object.fromEntries(FIELDS.map(f => [f, value]))
const deep = depth => JSON.parse('{"a":'.repeat(depth) + '1' + '}'.repeat(depth))
const BODIES = [
  ['empty body', {}], ['null values', every(null)], ['numbers instead of text', every(12345)], ['negative and huge numbers', every(-9e15)],
  ['arrays instead of values', every(['a'])], ['objects instead of values', every({ a: 1 })], ['booleans instead of values', every(true)],
  ['very long text', every('x'.repeat(5000))], ['unicode and control characters', every('Zoë 👶 स्वागत \u202e\u0007 <script>alert(1)</script> \' " ; --')],
  ['operator injection', { email: { $ne: null }, password: { $gt: '' }, status: { $in: ['approved'] } }],
  ['prototype keys', JSON.parse('{"__proto__":{"isAdmin":true},"constructor":{"prototype":{"x":1}}}')],
  ['extra privileged fields', { role: 'superadmin', isAdmin: true, credits: 999999, adminPermissions: ['staff.manage'], emailVerified: true, verification: { status: 'approved' }, accepting: true, goodwillInr: 99999 }],
  ['deeply nested object', deep(2000)],
]
const UPLOAD = /care\/documents$|verification-image$|expert\/profile\/photo$|care\/content\/images$|admin\/experts\/:id\/photo$/

// 1. Who may call each route (ordinary request, one call per kind of caller).
const callers = { visitor: null, mother: users.mother, expert: users.expert, pendingExpert: users.pendingExpert, staffNoRights: users.staff, admin: users.admin }
const access = []
for (const route of routes) {
  const row = { method: route.method.toUpperCase(), path: route.path }
  const path = fill(route.path, { ...ids, booking: '0'.repeat(24), done: '0'.repeat(24), requested: '0'.repeat(24) }, users)
  for (const [label, as] of Object.entries(callers)) {
    const res = await send(route.method, path.replace(/[a-f0-9]{24}/g, '0'.repeat(24)), { as, body: {} })
    row[label] = res.status
    if (!clean(res) || res.status === 500) record(route, `call as ${label}`, res, false)
  }
  access.push(row)
  for (const user of Object.values(users)) if (user) await world.User.updateOne({ _id: user.id }, { $set: { status: user.status, tokenVersion: 0 } })
}
say('access matrix: ' + access.length)

// 2. Bad input, sent by a caller the route accepts.
for (const route of routes) {
  const row = access.find(a => a.method === route.method.toUpperCase() && a.path === route.path)
  const who = ['mother', 'expert', 'admin', 'pendingExpert', 'visitor'].find(label => ![401, 403].includes(row[label])) || 'admin'
  const as = callers[who], path = fill(route.path, ids, users), method = route.method

  // The Google Calendar return address is public by design: it checks a signed state value and redirects.
  const guarded = [401, 403].includes(row.visitor) && !route.path.endsWith('/google/callback')
  if (guarded) {
    record(route, 'no token is refused', { status: row.visitor }, [401, 403].includes(row.visitor))
    const forged = await send(method, path, { headers: { Authorization: 'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.' }, body: {} })
    survives(route, 'forged token is refused', forged, [401, 403])
  }
  if (route.path.includes(':')) {
    for (const [label, bad] of [['malformed id', 'abc'], ['text of id length', 'z'.repeat(24)], ['path traversal id', '..%2F..%2F..%2Fetc%2Fpasswd'], ['null byte id', '%00'], ['very long id', 'a'.repeat(2000)]]) {
      const res = await send(method, route.path.replace(/:\w+/g, bad), { as, body: {} })
      // Text parameters (:slug, :kind, :resource) may simply not be found.
      survives(route, label, res, [200, 201, 400, 401, 403, 404, 409, 414, 415, 422, 503].filter(s => bad === 'abc' || !/:(id|documentId|photoId)\b/.test(route.path) || s >= 300))
    }
    if (/:(id|photoId|documentId)\b/.test(route.path)) survives(route, 'non-existent record', await send(method, route.path.replace(/:\w+/g, '0'.repeat(24)), { as, body: {} }), [400, 401, 403, 404, 409, 422, 503])
  }
  if (method === 'get') {
    for (const [label, query] of [['negative pagination', { page: -5, limit: -5 }], ['huge pagination', { page: 1e12, limit: 1e12 }], ['text pagination', { page: 'abc', limit: 'abc' }], ['array parameters', { page: ['1', '2'], limit: ['a'], q: ['a', 'b'] }], ['regex in search', { q: '(a+)+$[', search: '.*', sort: '__proto__' }], ['very long search', { q: 'q'.repeat(4000) }], ['unknown parameters', { nope: '1', admin: 'true', role: 'superadmin' }]]) {
      const res = await send(method, path, { as, query })
      survives(route, label, res)
      if (label === 'huge pagination' && res.status === 200 && Array.isArray(res.body?.items)) record(route, 'page size is bounded', res, res.body.items.length <= 100)
      timings[route.method.toUpperCase() + ' ' + route.path] ??= res.ms
    }
    const res = await send(method, path, { as, query: 'q[$ne]=1&status[$gt]=' })
    survives(route, 'operator injection in query', res)
  } else {
    for (const [label, body] of BODIES) {
      const res = await send(method, path, { as, body })
      survives(route, label, res)
      // Listed for review: a 2xx here means the route accepted (or ignored) input that is mostly nonsense.
      if (res.status >= 200 && res.status < 300) accepted.push(`${route.method.toUpperCase()} ${route.path} :: ${label} -> ${res.status}`)
    }
    survives(route, 'malformed JSON', await send(method, path, { as, raw: '{"a":' }), [400, 401, 403, 404, 415])
    survives(route, 'array as the body', await send(method, path, { as, raw: '[1,2,3]' }))
    survives(route, 'plain text body', await send(method, path, { as, raw: 'hello', type: 'text/plain' }), [400, 401, 403, 404, 415])
    if (!route.path.includes('webhooks')) survives(route, 'form-encoded body', await send(method, path, { as, raw: 'a=1&b=2', type: 'application/x-www-form-urlencoded' }), [400, 401, 403, 404, 415])
    const big = JSON.stringify({ text: 'x'.repeat((UPLOAD.test(route.path) ? 16 : 2) * 1024 * 1024) })
    survives(route, 'oversized body', await send(method, path, { as, raw: big }), [401, 403, 404, 413])
  }
}
say('input checks done')

// 3. Another account must not read or change the owner's records.
const WATCH = ['bookings', 'sessionnotes', 'careplantasks', 'journalentries', 'threads', 'messages', 'reviews', 'groupregistrations', 'privatedocuments', 'refundrequests', 'communityposts', 'notifications', 'motherprofiles', 'livenotes', 'services', 'payouts']
async function createSnapshot() {
  const out = {}
  for (const name of WATCH) out[name] = JSON.stringify(await mongoose.connection.collection(name).find().sort({ _id: 1 }).toArray())
  return out
}
const PUBLIC_BY_DESIGN = /\/experts\/|\/content\/|\/community\/posts|^\/api\/content/
for (const route of routes.filter(r => r.path.includes(':') && /:(id|documentId)\b/.test(r.path))) {
  if (route.path.startsWith('/api/admin')) continue // covered by the access matrix
  for (const [label, as] of [['another mother', users.otherMother], ['another expert', users.otherExpert], ['pending expert', users.pendingExpert]]) {
    const before = await createSnapshot()
    const res = await send(route.method, fill(route.path, ids, users), { as, body: { reason: 'other person', text: 'other', status: 'cancelled', date: world.day(6), startAt: world.day(6) + 'T10:00:00+05:30', stars: 1, title: 't', completed: true, summary: 's', body: 'b', acceptedTerms: true, proposals: [world.day(8) + 'T10:00:00+05:30'] } })
    const leaked = /OWNER-PRIVATE/.test(JSON.stringify(res.body) + res.text)
    const after = await createSnapshot()
    // Joining a public group or reporting a public post adds the caller's own entry; the owner's stays untouched.
    const own = (name, text) => JSON.parse(text).filter(d => ![users.otherMother.id, users.otherExpert.id, users.pendingExpert.id].some(id => String(d.mother || d.user || d.author || '') === id))
    const changed = WATCH.filter(name => JSON.stringify(own(name, before[name])) !== JSON.stringify(own(name, after[name])))
      .filter(name => !(name === 'communityposts' && route.path.endsWith('/report')) && !(name === 'reviews' && route.path.endsWith('/report')) && !(name === 'messages' && route.path.endsWith('/report') && res.status < 300))
    const publicRoute = PUBLIC_BY_DESIGN.test(route.path) || /groups\/:id\/(register|leave)|reviews\/:id\/report|posts\/:id\/report/.test(route.path)
    record(route, `${label} cannot use the owner's record`, res, !leaked && !changed.length && (publicRoute || res.status >= 300 || route.path.endsWith('/acknowledge') && !changed.length) && res.status !== 500,
      leaked ? 'owner data returned' : changed.length ? 'owner data changed: ' + changed.join() : `status ${res.status}`)
  }
}
say('ownership checks done')

// 4. A method a path does not offer.
const paths = [...new Set(routes.map(r => r.path))]
for (const path of paths) {
  const concrete = fill(path, ids, users)
  const match = routes.filter(r => new RegExp('^' + r.path.replace(/:\w+/g, '[^/]+') + '$').test(concrete)).map(r => r.method)
  const missing = ['get', 'post', 'put', 'patch', 'delete'].find(m => !match.includes(m))
  if (!missing) continue
  const res = await send(missing, concrete, { as: users.admin, body: {} })
  record({ method: missing, path }, 'unsupported method returns 405', res, res.status === 405 && clean(res) && Boolean(res.headers.allow), `status ${res.status}`)
}

const failed = results.filter(r => !r.pass)
const byCheck = {}
for (const r of results) { const c = byCheck[r.check] ||= { pass: 0, fail: 0 }; c[r.pass ? 'pass' : 'fail']++ }
mkdirSync(new URL('../../audit-reports/results/', import.meta.url), { recursive: true })
writeFileSync(new URL('../../audit-reports/results/api-matrix.json', import.meta.url), JSON.stringify({ routes: routes.length, requests: serial, checks: results.length, failed: failed.length, byCheck, access, failures: failed, acceptedOddInput: accepted, slowestReadMs: Object.entries(timings).sort((a, b) => b[1] - a[1]).slice(0, 10) }, null, 1))
say(`${routes.length} routes, ${serial} requests, ${results.length} checks, ${failed.length} failed`)
if (process.env.AUDIT_PROFILE) {
  await (await import('../../src/care/jobs.js')).tickJobs()
  const plans = await writeQueryPlans(mongoose)
  say(`${plans.shapes} query shapes, ${plans.scans.length} filtered queries read a whole collection`)
}
await world.stop()
process.exit(failed.length ? 1 : 0)
