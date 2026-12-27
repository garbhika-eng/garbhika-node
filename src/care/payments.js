import Booking from '../models/Booking.js'
import { groupPayment } from './groups.js'
import { Mother, Subscription, WebhookEvent } from './models.js'
import { assert } from '../utils/validation.js'
import { validSignature } from './security.js'
import { securityEvent } from '../services/security-log.js'
import { paymentMock,razor } from './integrations.js'
import { onConfirmed,refundBooking,transaction,alert } from './booking.js'
import { plans,DAY } from './policy.js'
export async function processPayment(payment) {
 if (!['authorized', 'captured'].includes(payment.status)) return
 const captured = payment.status === 'captured'
 for (let attempt = 0; attempt < 3; attempt++) {
   const booking = await Booking.findOne({ 'payment.orderId': payment.order_id })
   if (!booking) { await groupPayment(payment); return }
   assert(payment.currency === 'INR' && payment.amount === Math.round(booking.payment.amount * 100), 'Payment amount/currency mismatch.', 400)
   if (booking.payment.captured && booking.payment.paymentId === payment.id) {
     if (booking.status === 'confirmed') await onConfirmed(booking, { repeat: true })
     return
   }

   const terminal = ['cancelled', 'cancelled_by_mother', 'cancelled_by_expert', 'cancelled_by_admin', 'declined', 'expired'].includes(booking.status)
   const expired = booking.status === 'held' && +booking.holdUntil <= Date.now()
   const status = terminal ? booking.status : expired ? 'expired' :
     captured && booking.status === 'held' ? 'confirmed' : booking.status
   const result = await Booking.findOneAndUpdate({
     _id: booking.id, status: booking.status, updatedAt: booking.updatedAt,
     'payment.captured': booking.payment.captured ?? { $exists: false },
   }, { $set: {
     status,
     'payment.paymentId': payment.id,
     'payment.status': payment.status,
     'payment.captured': captured,
   } }, { returnDocument: 'after' })
   if (!result) continue

   if (captured && (terminal || expired)) await refundBooking(result, result.payment.refundFraction || 1)
   if (result.status === 'confirmed') await onConfirmed(result)
   return
 }
 assert(false, 'Booking changed during payment processing. Retry the payment update.', 409)
}
export async function paymentWebhook(req,res,next) {
 try{
   if(!validSignature(req.body,req.get('x-razorpay-signature'),process.env.RAZORPAY_WEBHOOK_SECRET)){
     securityEvent(req,'webhook.rejected',{result:'denied',details:{provider:'razorpay'}})
     assert(false,'Invalid webhook signature.',401)
   }
   const event=JSON.parse(req.body.toString()),key=req.get('x-razorpay-event-id')
   if(key&&await WebhookEvent.exists({key,processedAt:{$exists:true}}))return res.json({received:true})
   const p=event.payload?.payment?.entity
   if(p&&['payment.authorized','payment.captured','order.paid'].includes(event.event))await processPayment(p)
   if(event.event==='subscription.charged'){
     const provider=event.payload?.subscription?.entity,sub=await Subscription.findOne({providerId:provider?.id})
     if(sub&&p){await transaction(async session=>{
       const seen=await WebhookEvent.exists({key:'renewal:'+p.id}).session(session);if(seen)return
       const plan=sub.pendingPlan||sub.plan
       await Mother.updateOne({user:sub.mother},{$set:{plan,credits:plans[plan].credits,renewsAt:new Date(provider.current_end*1000)}},{session})
       await Subscription.updateOne({_id:sub.id},{$set:{plan,status:'active',currentPeriodEnd:new Date(provider.current_end*1000),paymentId:p.id,pendingPlan:null,renewalFailures:0}},{session})
       await WebhookEvent.create([{key:'renewal:'+p.id,processedAt:new Date()}],{session})
     });await alert(sub.mother,'subscription.renewed','Membership renewed','Your session credits have been reset.')}
   }
   if(['subscription.halted','subscription.cancelled','subscription.completed'].includes(event.event)){
     const provider=event.payload?.subscription?.entity
     const sub=await Subscription.findOneAndUpdate({providerId:provider?.id},{$set:{status:event.event.split('.')[1]}},{returnDocument: 'after'})
     if(sub)await alert(sub.mother,'subscription.changed','Membership status changed','Open Membership for payment and renewal details.')
   }
   if(key)await WebhookEvent.updateOne({key},{$set:{processedAt:new Date()}},{upsert:true})
   res.json({received:true})
 }catch(e){next(e)}
}
export async function mockPayment(b) {
 assert(paymentMock(),'Mock payments are available only in explicit development mode.',403)
 assert(b.payment.orderId?.startsWith('mock_'),'This order is not a mock order.')
 if(b.payment.captured)return b
 const status=b.mode==='request'&&b.status!=='held'?'authorized':'captured'
 await processPayment({order_id:b.payment.orderId,id:'mock_pay_'+b.id,status,amount:Math.round(b.payment.amount*100),currency:'INR'})
 return Booking.findById(b.id)
}
export async function createSubscription(user,plan) {
 assert(['village','premium'].includes(plan),'Choose a paid membership.')
 await Subscription.updateMany({mother:user.id,status:'created',createdAt:{$lt:new Date(Date.now()-3600000)}},{$set:{status:'expired'}})
 assert(!await Subscription.exists({mother:user.id,status:{$in:['active','created','authenticated']}}),'Manage or cancel your current membership first.',409)
 if(paymentMock()){
   const end=new Date(Date.now()+30*DAY)
   const sub=await Subscription.create({mother:user.id,plan,status:'active',currentPeriodEnd:end,providerId:'mock_'+Date.now()})
   await Mother.updateOne({user:user.id},{$set:{plan,credits:plans[plan].credits,renewsAt:end}})
   return {subscription:sub,mock:true}
 }
 const planId=process.env[plan==='village'?'RAZORPAY_VILLAGE_PLAN_ID':'RAZORPAY_PREMIUM_PLAN_ID'];assert(planId,'Configure Razorpay recurring plan IDs.',503)
 const provider=await razor('/subscriptions',{plan_id:planId,total_count:120,quantity:1,customer_notify:1,notes:{mother:user.id,plan}})
 const sub=await Subscription.create({mother:user.id,plan,status:'created',providerId:provider.id})
 return {subscription:sub,subscriptionId:provider.id,keyId:process.env.RAZORPAY_KEY_ID}
}
