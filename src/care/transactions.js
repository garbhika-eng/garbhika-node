import mongoose from 'mongoose'
import { assert } from '../utils/validation.js'

// Requires an Atlas/replica-set or sharded MongoDB deployment. Never silently
// run multi-document changes without a transaction.
export async function transaction(fn) {
 const session = await mongoose.startSession()
 try {
   const result = await session.withTransaction(() => fn(session), {
     readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }
   })
   result?.$session?.(null)
   return result
 } catch (error) {
   if (error.code === 20 || error.codeName === 'IllegalOperation' && /transaction/i.test(error.message))
     assert(false, 'This operation requires a transaction-capable database. Contact support.', 503)
   throw error
 } finally { await session.endSession() }
}
