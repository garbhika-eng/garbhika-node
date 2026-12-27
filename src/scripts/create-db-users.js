// Creates the limited database accounts for a self-managed MongoDB. Run once with an administrator
// connection. (On MongoDB Atlas create the same two users in Database Access instead.)
//
//   MONGODB_ADMIN_URI=... APP_DB_PASSWORD=... BACKUP_DB_PASSWORD=... node src/scripts/create-db-users.js
import { MongoClient } from 'mongodb'

const { MONGODB_ADMIN_URI, APP_DB_PASSWORD, BACKUP_DB_PASSWORD } = process.env
const name = process.env.DB_NAME || 'garbhika'
for (const [key, value] of Object.entries({ MONGODB_ADMIN_URI, APP_DB_PASSWORD, BACKUP_DB_PASSWORD }))
  if (!value) throw new Error(`Set ${key}.`)
for (const value of [APP_DB_PASSWORD, BACKUP_DB_PASSWORD])
  if (value.length < 24) throw new Error('Database passwords must be at least 24 random characters (openssl rand -hex 24).')

const client = await new MongoClient(MONGODB_ADMIN_URI).connect()
try {
  const db = client.db(name)
  // readWrite: documents and indexes in this one database. No user management, no other databases.
  for (const [user, pwd, role] of [['garbhika_app', APP_DB_PASSWORD, 'readWrite'], ['garbhika_backup', BACKUP_DB_PASSWORD, 'read']]) {
    const exists = (await db.command({ usersInfo: user })).users.length
    await db.command({ [exists ? 'updateUser' : 'createUser']: user, pwd, roles: [{ role, db: name }] })
    console.log(`${exists ? 'Updated' : 'Created'} ${user} (${role} on ${name})`)
  }
} finally {
  await client.close()
}
