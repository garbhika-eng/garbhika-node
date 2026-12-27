// Read-only check of a database: references that point at nothing, duplicates that should be impossible,
// and balances that cannot be right. It changes nothing.
//   MONGODB_URI=... node audit/db-integrity.mjs
import mongoose from 'mongoose'
import { pathToFileURL } from 'node:url'

await Promise.all(['../src/care/models.js', '../src/content/models.js', '../src/models/User.js', '../src/models/Booking.js', '../src/models/AuditLog.js'].map(file => import(file)))

/** Every `ref` declared in a schema, including those inside arrays and sub-documents. */
function references(schema, prefix = '') {
  const found = []
  for (const [name, type] of Object.entries(schema.paths)) {
    const ref = type.options?.ref || type.caster?.options?.ref || type.embeddedSchemaType?.options?.ref
    if (typeof ref === 'string') found.push([prefix + name, ref])
    if (type.schema) found.push(...references(type.schema, prefix + name + '.'))
  }
  return found
}

export async function checkIntegrity(connection = mongoose.connection) {
  const db = connection.db
  const orphans = []
  let checked = 0
  for (const model of Object.values(mongoose.models)) {
    for (const [path, ref] of references(model.schema)) {
      const target = mongoose.models[ref]
      if (!target) continue
      checked++
      // Care records point at the account id of a mother or expert, not at the profile document.
      const sources = [target.collection.name]
      const parts = path.split('.')
      const unwind = parts.map((_, i) => ({ $unwind: '$' + parts.slice(0, i + 1).join('.') }))
      const rows = await db.collection(model.collection.name).aggregate([
        ...unwind,
        { $match: { [path]: { $type: 'objectId' } } },
        { $lookup: { from: sources[0], localField: path, foreignField: '_id', as: 'hit' } },
        { $match: { hit: { $size: 0 } } },
        { $count: 'n' },
      ]).toArray()
      if (rows[0]?.n) orphans.push({ collection: model.collection.name, field: path, pointsTo: sources[0], missing: rows[0].n })
    }
  }
  const duplicates = async (collection, match, key) => (await db.collection(collection).aggregate([
    { $match: match }, { $group: { _id: key, n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }, { $count: 'n' },
  ]).toArray())[0]?.n || 0
  return {
    referenceFieldsChecked: checked,
    orphans,
    duplicateEmails: await duplicates('users', {}, { $toLower: '$email' }),
    doubleBookedSlots: await duplicates('bookings', { status: { $in: ['confirmed', 'in_progress', 'held'] } }, { expert: '$expert', startAt: '$startAt' }),
    negativeCredits: await db.collection('mothers').countDocuments({ credits: { $lt: 0 } }),
    bookingsEndingBeforeStart: await db.collection('bookings').countDocuments({ $expr: { $and: [{ $ne: [{ $type: '$endAt' }, 'missing'] }, { $lte: ['$endAt', '$startAt'] }, { $gt: ['$startAt', null] }] } }),
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  if (!process.env.MONGODB_URI) { console.error('Set MONGODB_URI (a read-only account is enough).'); process.exit(1) }
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false, serverSelectionTimeoutMS: 8000 })
  const result = await checkIntegrity()
  console.log(JSON.stringify(result, null, 2))
  await mongoose.disconnect()
  process.exit(result.orphans.length || result.duplicateEmails || result.doubleBookedSlots || result.negativeCredits || result.bookingsEndingBeforeStart ? 2 : 0)
}
