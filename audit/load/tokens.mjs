// Signs short-lived access tokens for seeded test users, so load runs measure the API and not password hashing.
import { readFileSync, writeFileSync } from 'node:fs'
const { signAccessToken } = await import('../../src/care/security.js')
const file = process.env.LOAD_FIXTURE || 'load-fixture.json', data = JSON.parse(readFileSync(file, 'utf8'))
data.tokens = data.mothers.slice(0, 1000).map(user => signAccessToken({ id: user, tokenVersion: 0 }, { sid: 'load' }))
data.mother = data.mothers.slice(0, 1000)
writeFileSync(file, JSON.stringify(data))
console.log(`Signed ${data.tokens.length} tokens (valid 15 minutes).`)
