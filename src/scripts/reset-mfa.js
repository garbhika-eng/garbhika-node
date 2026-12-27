// Break-glass for someone who lost both the authenticator app and the recovery codes (usually the owner).
// Needs access to the server and its database settings. Usage: node src/scripts/reset-mfa.js person@example.com
import 'dotenv/config'
import { connectDatabase, disconnectDatabase } from '../config/db.js'
import User from '../models/User.js'
import { Refresh } from '../care/models.js'
import { recordAudit } from '../services/audit.js'

const email = String(process.argv[2] || '').trim().toLowerCase()
if (!email) {
  console.error('Usage: node src/scripts/reset-mfa.js <account email>')
  process.exit(1)
}
await connectDatabase()
const user = await User.findOne({ email })
if (!user) {
  console.error('No account has that email.')
  await disconnectDatabase()
  process.exit(1)
}
await User.updateOne({ _id: user.id }, { $set: { mfaEnabled: false }, $unset: { mfaSecret: 1, mfaPending: 1, mfaRecovery: 1, mfaEnabledAt: 1, mfaLastStep: 1 }, $inc: { tokenVersion: 1 } })
await Refresh.deleteMany({ user: user.id })
await recordAudit({ actor: user, action: 'auth.mfa_reset_from_server', resource: 'users', resourceId: user.id })
console.log(`Two-step sign-in was reset for ${email}. Sign in again to set up the authenticator app.`)
await disconnectDatabase()
