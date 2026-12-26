// Read-only. Lists approved experts who will be left out of the directory and new bookings
// until they upload a photo or fill in missing details. Changes nothing.
import 'dotenv/config'
import mongoose from 'mongoose'
import User from '../src/models/User.js'
import Booking from '../src/models/Booking.js'
import { Expert } from '../src/care/models.js'
import { profileCompletion } from '../src/care/profile-completion.js'

if (!process.env.MONGODB_URI) throw new Error('Set MONGODB_URI in backend/.env first.')
try {
  await mongoose.connect(process.env.MONGODB_URI)
  const rows = []
  for (const profile of await Expert.find({ 'verification.status': 'approved' })) {
    const completion = profileCompletion(profile)
    if (completion.complete) continue
    const user = await User.findById(profile.user)
    if (!user) continue
    rows.push({
      name: user.name, email: user.email, account: user.status, accepting: profile.accepting === true,
      upcoming: await Booking.countDocuments({ expert: profile.user, status: { $in: ['requested', 'proposed', 'held', 'confirmed'] } }),
      missing: completion.missing.map(item => item.key).join(', '),
    })
  }
  console.log(`${rows.length} approved expert profile(s) are incomplete.`)
  if (rows.length) console.table(rows)
} finally { await mongoose.disconnect() }
