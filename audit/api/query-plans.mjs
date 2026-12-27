// With AUDIT_PROFILE=1 the endpoint checks also record every database query and its plan:
//   AUDIT_PROFILE=1 node audit/api/run.mjs      -> audit-reports/results/query-plans.json
import { mkdirSync, writeFileSync } from 'node:fs'

export async function startProfiling(mongoose) {
  const db = mongoose.connection.db
  await db.createCollection('system.profile', { capped: true, size: 2e8 })
  await db.command({ profile: 2 })
}

// The shape of a filter: the field names and operators, without the values.
const shape = value => {
  // Every clause of an $or matters for its plan, so keep each different one.
  if (Array.isArray(value)) return value.length && value[0]?.constructor === Object ? [...new Set(value.map(v => JSON.stringify(shape(v))))].map(v => JSON.parse(v)) : '[]'
  if (value && value.constructor === Object) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]))
  return 1
}

export async function writeQueryPlans(mongoose) {
  const db = mongoose.connection.db
  await db.command({ profile: 0 })
  const seen = new Map()
  for await (const entry of db.collection('system.profile').find({ planSummary: { $exists: true } })) {
    const command = entry.originatingCommand || entry.command || {}
    const filter = command.filter || command.query || command.q || command.pipeline?.[0]?.$match || {}
    const sort = command.sort || command.pipeline?.find(stage => stage.$sort)?.$sort
    const collection = entry.ns.slice(entry.ns.indexOf('.') + 1)
    if (collection.startsWith('system.')) continue
    const key = JSON.stringify([collection, shape(filter), sort || null])
    const row = seen.get(key) || { collection, filter: shape(filter), sort: sort || null, plan: entry.planSummary, times: 0, sortedInMemory: false }
    row.times += 1
    row.sortedInMemory ||= Boolean(entry.hasSortStage)
    if (entry.planSummary.includes('COLLSCAN')) row.plan = entry.planSummary
    seen.set(key, row)
  }
  const shapes = [...seen.values()].sort((a, b) => a.collection.localeCompare(b.collection) || b.times - a.times)
  // Reading a whole collection on purpose (no filter at all) is not a missing index.
  const scans = shapes.filter(row => row.plan.includes('COLLSCAN') && Object.keys(row.filter).length)
  mkdirSync(new URL('../../audit-reports/results/', import.meta.url), { recursive: true })
  writeFileSync(new URL('../../audit-reports/results/query-plans.json', import.meta.url), JSON.stringify({ shapes: shapes.length, filteredScans: scans.length, scans, all: shapes }, null, 1))
  return { shapes: shapes.length, scans }
}
