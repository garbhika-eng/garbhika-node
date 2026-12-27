// Re-encrypts stored health data with a new key.
//
//   1. Take a backup and test that it restores.
//   2. Set HEALTH_DATA_KEY to the new key and HEALTH_DATA_KEY_PREVIOUS to the old one, then restart the API.
//   3. node src/scripts/rotate-health-key.js            (dry run: only counts)
//      node src/scripts/rotate-health-key.js --apply    (rewrites the values)
//   4. When it reports 0 remaining, remove HEALTH_DATA_KEY_PREVIOUS and restart.
import 'dotenv/config'
import { pathToFileURL } from 'node:url'
import { createDecipheriv } from 'node:crypto'
import { connectDatabase, disconnectDatabase } from '../config/db.js'
import { decrypt, encrypt, decryptBuffer, encryptBuffer } from '../care/security.js'
import { Mother, Expert, ExpertPhoto, Note, Journal, Message, Document, LiveNote } from '../care/models.js'
import Booking from '../models/Booking.js'
import User from '../models/User.js'

// Does this value already open with the current key alone?
function current(value) {
  const parts = Buffer.isBuffer(value)
    ? [value.subarray(0, 12), value.subarray(12, 28), value.subarray(28)]
    : String(value).split('.').map(part => Buffer.from(part, 'base64'))
  try {
    const cipher = createDecipheriv('aes-256-gcm', Buffer.from(process.env.HEALTH_DATA_KEY, 'hex'), parts[0], { authTagLength: 16 })
    cipher.setAuthTag(parts[1])
    Buffer.concat([cipher.update(parts[2]), cipher.final()])
    return true
  } catch {
    return false
  }
}

const FIELDS = [
  [Mother, 'medicalCipher'], [Expert, 'googleCipher'], [ExpertPhoto, 'cipher'], [Note, 'privateCipher'],
  [Journal, 'noteCipher'], [Message, 'bodyCipher'], [Document, 'cipher'], [LiveNote, 'cipher'],
  [Booking, 'intakeCipher'], [Booking, 'request.noteCipher'], [User, 'mfaSecret'], [User, 'mfaPending'],
]
const read = (document, path) => path.split('.').reduce((value, key) => value?.[key], document)
const asBuffer = value => value?._bsontype === 'Binary' ? Buffer.from(value.buffer) : value

function reencrypted(value) {
  return Buffer.isBuffer(value) ? encryptBuffer(decryptBuffer(value)) : encrypt(decrypt(value))
}

export async function rotateHealthKey({ apply = false, log = () => {} } = {}) {
  if (!/^[a-fA-F0-9]{64}$/.test(process.env.HEALTH_DATA_KEY || '')) throw new Error('Set HEALTH_DATA_KEY to the new 64-character hex key.')
  if (!/^[a-fA-F0-9]{64}$/.test(process.env.HEALTH_DATA_KEY_PREVIOUS || '')) throw new Error('Set HEALTH_DATA_KEY_PREVIOUS to the old key.')
  const totals = { found: 0, outdated: 0, rewritten: 0, unreadable: 0 }
  for (const [model, path] of FIELDS) {
    for await (const row of model.collection.find({ [path]: { $exists: true, $nin: [null, ''] } }, { projection: { [path]: 1 } })) {
      const stored = read(row, path), value = asBuffer(stored)
      totals.found++
      if (current(value)) continue
      totals.outdated++
      let next
      try { next = reencrypted(value) } catch { totals.unreadable++; log(`Cannot read ${model.modelName}.${path} of ${row._id}`); continue }
      if (!apply) continue
      // Only replaces the exact value that was read, so a change made meanwhile is never overwritten.
      const result = await model.collection.updateOne({ _id: row._id, [path]: stored }, { $set: { [path]: next } })
      totals.rewritten += result.modifiedCount
    }
  }
  // Earlier versions of session notes keep their own encrypted private notes.
  for await (const note of Note.collection.find({ 'versions.privateCipher': { $exists: true } }, { projection: { versions: 1 } })) {
    let changed = false
    const versions = note.versions.map(version => {
      if (!version.privateCipher) return version
      totals.found++
      if (current(version.privateCipher)) return version
      totals.outdated++
      try { const privateCipher = reencrypted(version.privateCipher); changed = true; return { ...version, privateCipher } }
      catch { totals.unreadable++; return version }
    })
    if (apply && changed) {
      const result = await Note.collection.updateOne({ _id: note._id, versions: note.versions }, { $set: { versions } })
      if (result.modifiedCount) totals.rewritten += versions.filter((v, i) => v !== note.versions[i]).length
    }
  }
  return totals
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const apply = process.argv.includes('--apply')
  await connectDatabase()
  const totals = await rotateHealthKey({ apply, log: console.warn })
  console.log(apply ? 'Rotation finished:' : 'Dry run (nothing changed):', totals)
  console.log('Remaining with the old key:', totals.outdated - totals.rewritten)
  await disconnectDatabase()
  process.exit(totals.unreadable ? 1 : 0)
}
