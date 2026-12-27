import mongoose from 'mongoose'

export async function connectDatabase(uri = process.env.MONGODB_URI) {
  if (!uri) throw new Error('MONGODB_URI is required')
  mongoose.set('strictQuery', true)
  // A request must not hang for half a minute while the database is away (the driver's default is 30 s).
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 8000 })
  return mongoose.connection
}

export async function disconnectDatabase() {
  await mongoose.disconnect()
}
