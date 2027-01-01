import { profileCompletion } from './profile-completion.js'
import { newMeeting, queueMeeting, retireMeeting } from './booking-meet.js'
import { reservedMinutes, slotWriteError } from './booking-slots.js'
import { requireMotherBookingProfile } from './mother-profile.js'
import {credentialBlock} from './credentials.js'
import mongoose from 'mongoose'
import { googleBusy, hasMeetCalendar, canHoldCalls } from './google.js'
import { transaction } from './transactions.js'
export { transaction } from './transactions.js'
import { emitUser } from './realtime.js'
import Booking from '../models/Booking.js'
import User from '../models/User.js'
import { Availability, Expert, Mother, Service, Thread, Notification, Job, Group, Settings, Review } from './models.js'
import { assert } from '../utils/validation.js'
import { DAY,HOUR,MIN,istDate,validDate,cancellationPolicy } from './policy.js'
import { encrypt } from './security.js'
import { razor,paymentMock,paymentsConfigured,unpaidBlocked } from './integrations.js'
// Serialize appointment changes for both participants within the transaction.
export async function lockParticipants(expertId, motherId, session) {
  assert((await Expert.updateOne({user:expertId},{$inc:{lockVersion:1}},{session})).matchedCount,'Expert is unavailable.',409)
  assert((await Mother.updateOne({user:motherId},{$inc:{bookingLockVersion:1}},{session})).matchedCount,'Mother profile unavailable.',409)
  assert(await User.exists({_id:motherId,status:'active'}).session(session),'Mother account is unavailable.',409)
}
export const activeExpertIds=()=>User.find({role:'expert',status:'active'}).distinct('_id')
export async function findCoach() {return Expert.findOne({'verification.status':'approved',isCoach:true,user:{$in:await activeExpertIds()}}).sort({createdAt:1})}
export async function motherFor(user) {
  let m=await Mother.findOne({user:user.id})
  if(!m) {
    const coach=await findCoach()
    try{m=await Mother.create({user:user.id,coach:coach?.user,stage:user.profile?.stage==='Pregnant'?'pregnant':user.profile?.stage==='Postpartum'?'postpartum':'ttc',dueDate:user.profile?.dueDate||undefined,language:user.profile?.language||'English',interests:user.profile?.services||[]})}catch(e){if(e.code!==11000)throw e;m=await Mother.findOne({user:user.id})}
  }
  return m
}
export async function alert(user,type,title,body,payload={},key) {
  if(!user)return
  let n
  try {
    n = await Notification.create({user,type,title,body,payload,...(key?{dedupe:key}:{})})
    emitUser(user,'notification:new',{id:n.id,title})
  } catch (error) {
    if (!key || error.code !== 11000) throw error
    n = await Notification.findOne({ dedupe: key })
    if (!n) throw error
  }
  await Job.updateOne({key:'channels:'+n.id},{$setOnInsert:{type:'channels',payload:{notification:n.id},dueAt:new Date()}},{upsert:true})
  await Job.updateOne({key:'email:'+n.id},{$setOnInsert:{type:'email',payload:{notification:n.id},dueAt:new Date()}},{upsert:true})
}
export async function both(booking,type,title) {
  await Promise.all([alert(booking.mother,type,title,'Check your sessions for details.',{bookingId:booking.id}),alert(booking.expert,type,title,'Check your dashboard for details.',{bookingId:booking.id})])
}
const minutes=s=>Number(s.slice(0,2))*60+Number(s.slice(3))
export async function peekAvailability(id) {const existing=await Availability.findOne({expert:id});if(existing)return existing;const defaults=(await Settings.findOne({key:'bookingDefaults'}))?.value||{};return new Availability({expert:id,...defaults})}
export async function availabilityFor(id) {const defaults=(await Settings.findOne({key:'bookingDefaults'}))?.value||{};return await Availability.findOneAndUpdate({expert:id},{$setOnInsert:{expert:id,...defaults}},{returnDocument: 'after',upsert:true,setDefaultsOnInsert:true})}
async function availableExpert(expertId, now, session, reschedule = false) {
  const expert = await Expert.findOne({ user: expertId, ...(!reschedule ? { accepting: true } : {}),
    'verification.status': 'approved' }, null, session ? { session } : {}).select('+googleCipher')
  assert(expert && !credentialBlock(expert, now), 'Expert is unavailable.', 409)
  // Existing appointments can still be moved; only new ones need a complete profile.
  assert(reschedule || profileCompletion(expert).complete, 'This expert is completing their profile and is not taking new appointments yet.', 409)
  assert(canHoldCalls(expert), 'Video calls are not set up yet, so this session cannot be booked. Please contact Garbhika.', 409)
  assert(await User.exists({ _id: expertId, status: 'active' }).session(session || null), 'Expert account is unavailable.', 409)
  return expert
}

function hoursFor(availability, date, dow) {
  const overrides = availability.overrides.filter(block => block.date === date)
  return overrides.length ? overrides.filter(block => !block.closed) : availability.weekly.filter(block => block.dow === dow)
}

const activeBookings = now => ({
  $or: [{ status: { $in: ['confirmed', 'in_progress'] } }, { status: 'held', holdUntil: { $gt: new Date(now) } }],
})

const overlaps = (start, end, otherStart, otherEnd, buffer) =>
  +new Date(otherStart) < +end + buffer && +new Date(otherEnd) > +start - buffer

function appointment(service, availability, start, now) {
  const startAt = new Date(start), endAt = new Date(+startAt + service.durationMin * MIN)
  assert(Number.isFinite(+startAt) && +startAt >= now + availability.minNoticeH * HOUR &&
    +startAt <= now + availability.windowDays * DAY, 'Choose a time inside the booking window and minimum notice.')
  const local = new Date(+startAt + 330 * MIN), dateKey = istDate(startAt)
  const mm = local.getUTCHours() * 60 + local.getUTCMinutes()
  assert(hoursFor(availability, dateKey, local.getUTCDay()).some(block => mm >= minutes(block.start) &&
    mm + service.durationMin <= minutes(block.end)), 'This time is outside availability.', 409)
  const timeSlot = local.toISOString().slice(11,16)
  return { startAt, endAt, dateKey, timeSlot }
}

export function bookingDay(start) { assert(typeof start==='string'||start instanceof Date,'Choose a valid appointment time.');assert(Number.isFinite(+new Date(start)),'Choose a valid appointment time.');return istDate(start) }
export async function checkSlot(service, start, session, { ignoreId, now = Date.now(), reschedule = false, motherId, busy: checkedBusy } = {}) {
  const expert = await availableExpert(service.expert, now, session, reschedule)
  const a = await Availability.findOne({ expert: service.expert }, null, session ? { session } : {})
  assert(a, 'Expert has not configured availability.', 409)
  const slot = appointment(service, a, start, now)
  const { startAt, endAt, dateKey } = slot
  const buffer = a.bufferMin * MIN
  const query = { expert: service.expert, ...(ignoreId ? { _id: { $ne: ignoreId } } : {}), ...activeBookings(now) }
  assert(!await Booking.exists({ ...query, startAt: { $lt: new Date(+endAt + buffer) },
    endAt: { $gt: new Date(+startAt - buffer) } }).session(session || null), 'This time overlaps another booking.', 409)
  assert(await Booking.countDocuments({ ...query, dateKey }).session(session || null) < a.maxPerDay,
    'The expert has reached the daily booking limit.', 409)
  assert(!await Group.exists({ host: service.expert, status: 'live', startAt: { $lt: new Date(+endAt + buffer) },
    $expr: { $gt: [{ $add: ['$startAt', { $multiply: ['$durationMin', MIN] }] }, new Date(+startAt - buffer)] } })
    .session(session || null), 'This time overlaps a group session.', 409)
  if (motherId) assert(!await Booking.exists({mother:motherId,...(ignoreId?{_id:{$ne:ignoreId}}:{}),...activeBookings(now),startAt:{$lt:endAt},endAt:{$gt:startAt}}).session(session || null), 'You already have an appointment during this time.', 409)
  const busy = checkedBusy ?? await googleBusy(service.expert, dateKey)
  assert(!busy.some(block => overlaps(startAt, endAt, block.start, block.end, buffer)),
    'This time conflicts with Google Calendar.', 409)
  return { expert, a, ...slot, reservedMinutes: reservedMinutes(startAt, endAt, a.bufferMin) }
}

// Build a read-only availability view for the requested range. Final reservation
// still uses checkSlot and the unique index, so a stale list cannot double-book.
export async function slotsFor(expertId, serviceId, from, to, { limit = Infinity, forRequest = false, existingClient = false } = {}) {
  const service = await Service.findOne({ _id: serviceId, expert: expertId, active: true })
  assert(service, 'Service not found.', 404)
  assert(validDate(from) && validDate(to) && to >= from && +new Date(to) - +new Date(from) <= 31 * DAY,
    'Choose a date range of up to 31 days.')
  const a = await Availability.findOne({ expert: expertId })
  if (!a || (forRequest ? !a.allowRequests : !a.allowInstant) || limit <= 0) return []

  const now = Date.now()
  try { await availableExpert(expertId, now, undefined, existingClient) } catch (error) {
    if (error.status === 409) return []
    throw error
  }
  const buffer = a.bufferMin * MIN
  const lowerBound = new Date(+new Date(from + 'T00:00:00+05:30') - buffer)
  const upperBound = new Date(+new Date(to + 'T00:00:00+05:30') + DAY + buffer)
  const [occupied, groups] = await Promise.all([
    Booking.find({ expert: expertId, $and: [activeBookings(now), {
      $or: [{ dateKey: { $gte: from, $lte: to } }, { startAt: { $lt: upperBound }, endAt: { $gt: lowerBound } }],
    }] }).select('startAt endAt dateKey').lean(),
    Group.find({ host: expertId, status: 'live', startAt: { $lt: upperBound },
      $expr: { $gt: [{ $add: ['$startAt', { $multiply: ['$durationMin', MIN] }] }, lowerBound] } })
      .select('startAt durationMin').lean(),
  ])
  const groupTimes = groups.map(group => ({ startAt: group.startAt, endAt: new Date(+group.startAt + group.durationMin * MIN) }))
  const dailyCounts = new Map()
  for (const { dateKey } of occupied) dailyCounts.set(dateKey, (dailyCounts.get(dateKey) || 0) + 1)
  const results = []
  for (let value = +new Date(from); value <= +new Date(to); value += DAY) {
    const date = new Date(value), day = date.toISOString().slice(0, 10)
    if ((dailyCounts.get(day) || 0) >= a.maxPerDay) continue
    let busy
    daySlots: for (const block of hoursFor(a, day, date.getUTCDay())) {
      for (let minute = minutes(block.start); minute + service.durationMin <= minutes(block.end);
        minute += service.durationMin + a.bufferMin) {
        const startAt = new Date(+new Date(day + 'T00:00:00+05:30') + minute * MIN)
        if (+startAt < now + a.minNoticeH * HOUR || +startAt > now + a.windowDays * DAY) continue
        const endAt = new Date(+startAt + service.durationMin * MIN)
        if (occupied.some(row => overlaps(startAt, endAt, row.startAt, row.endAt, buffer)) ||
            groupTimes.some(row => overlaps(startAt, endAt, row.startAt, row.endAt, buffer))) continue
        if (!busy) {
          try { busy = await googleBusy(expertId, day) } catch (error) {
            if ([400, 409, 502, 503].includes(error.status)) break daySlots
            throw error
          }
        }
        if (busy.some(row => overlaps(startAt, endAt, row.start, row.end, buffer))) continue
        results.push({ startAt, endAt })
        if (results.length >= limit) return results
      }
    }
  }
  return results
}
export async function createBooking(user,input,{welcome=false,createdBy=null}={}) {
  const m=await requireMotherBookingProfile(user)
  assert(input.acceptedTerms===true,'Accept the booking, cancellation, and privacy terms before booking.')
  assert(String(input.reason||'').trim().length>=3,'Add a short reason for booking.')
  const service=await Service.findOne({_id:input.serviceId,active:true});assert(service,'Service not found.',404)
  assert(['instant','request'].includes(input.mode),'Choose instant or request booking.')
  assert(['credit','paid'].includes(input.paymentKind)||welcome&&input.paymentKind==='welcome','Choose credit or paid booking.')
  const paymentBypassed=input.paymentKind==='paid'&&!paymentsConfigured()
  // An administrator booking for a customer (createdBy) is a deliberate act and stays possible.
  assert(!(paymentBypassed&&service.priceInr>0&&!createdBy&&unpaidBlocked()),'Online payment is not available yet, so this session cannot be booked online. Please contact Garbhika.',409)
  if(welcome)assert(input.mode==='instant'&&service.type==='guidance'&&String(service.expert)===String(m.coach),'The free welcome call must be with your assigned coach.')
  const expert=await Expert.findOne({user:service.expert,accepting:true,'verification.status':'approved'});assert(expert&&!credentialBlock(expert)&&profileCompletion(expert).complete,'Expert is not bookable.',409)
  const a=await availabilityFor(service.expert);assert(input.mode==='instant'?a.allowInstant:a.allowRequests,'This booking mode is disabled.')
  if(input.mode==='request')assert(validDate(input.date)&&input.date>=istDate()&&+new Date(input.date)<=Date.now()+a.windowDays*DAY&&['morning','afternoon','evening'].includes(input.window),'Choose a valid request date and window.')
  if(input.paymentKind==='credit')assert(m.credits>0,'No membership credits are available.')
  await availableExpert(service.expert, Date.now())
  const busy = input.mode==='instant' ? await googleBusy(service.expert, bookingDay(input.startAt)) : undefined
  const booking=await transaction(async session=>{
    await lockParticipants(service.expert,user.id,session)
    const host=await availableExpert(service.expert,Date.now(),session)
    let slot={dateKey:input.date,timeSlot:'request-'+new mongoose.Types.ObjectId(),startAt:undefined,endAt:undefined}
    if(input.mode==='instant'){await Booking.updateMany({expert:service.expert,status:'held',holdUntil:{$lte:new Date()}},{$set:{status:'expired','payment.refundFraction':1,'payment.refundState':'pending'}},{session});slot=await checkSlot(service,input.startAt,session,{motherId:user.id,busy})}
    const instantCredit=input.mode==='instant'&&input.paymentKind==='credit',instantFree=welcome&&input.paymentKind==='welcome'
    const welcomeUsedAt = new Date()
    if(instantFree)assert((await Mother.updateOne({_id:m.id,welcomeUsedAt:null},{$set:{welcomeUsedAt}},{session})).modifiedCount,'Your free welcome call has already been used.',409)
    if(instantCredit)assert((await Mother.updateOne({_id:m.id,credits:{$gt:0}},{$inc:{credits:-1}},{session})).modifiedCount,'No credits are available.',409)
    try {
      const { dateKey, timeSlot, startAt, endAt, reservedMinutes } = slot
      const confirmed = instantCredit || instantFree || paymentBypassed
      const [booking] = await Booking.create([{
        mother: user.id,
        user: user.id,
        expert: service.expert,
        service: service.id,
        mode: input.mode,
        name: user.name,
        email: user.email,
        intakeCipher: encrypt(String(input.reason).trim().slice(0, 500)),
        createdBy: createdBy || undefined,
        termsAcceptedAt: new Date(),
        cancellationPolicyVersion: '2026-11-28',
        expertKey: String(service.expert),
        expertId: String(service.expert),
        expertName: (await User.findById(service.expert).session(session))?.name,
        preferredDate: startAt || new Date(input.date + 'T12:00:00+05:30'),
        dateKey, timeSlot, startAt, endAt, reservedMinutes,
        durationMin: service.durationMin,
        meeting: hasMeetCalendar(host) ? newMeeting() : undefined,
        status: input.mode === 'request' ? 'requested' : confirmed ? 'confirmed' : 'held',
        holdUntil: input.mode === 'instant' && !confirmed ? new Date(Date.now() + 10 * MIN) : undefined,
        request: input.mode === 'request' ? {
          date: input.date, window: input.window, noteCipher: encrypt(String(input.note || '').slice(0, 3000)),
          expiresAt: new Date(Date.now() + DAY),
        } : undefined,
        payment: {
          kind: paymentBypassed ? 'bypass' : input.paymentKind,
          amount: instantFree || paymentBypassed ? 0 : service.priceInr,
          status: paymentBypassed ? 'not_required' : instantFree ? 'welcome' : instantCredit ? 'credit_used' : 'pending',
          creditUsed: instantCredit,
          captured: instantCredit || instantFree,
        },
      }], { session })
      return booking
    } catch (error) {
      // Transaction rollback restores any credits or welcome-call claim.
      slotWriteError(error)
    }
  })
  if(input.paymentKind==='paid'&&!paymentBypassed){
    try{
      if(paymentMock()){booking.payment.orderId='mock_'+booking.id;booking.payment.status='mock_pending'}
      else {const order=await razor('/orders',{amount:service.priceInr*100,currency:'INR',receipt:booking.id,notes:{bookingId:booking.id},payment_capture:input.mode==='instant'?1:0});booking.payment.orderId=order.id}
      await booking.save()
    }catch(e){await Booking.updateOne({_id:booking.id},{$set:{status:'expired'}});throw e}
  }
  if(booking.status==='confirmed')await onConfirmed(booking)
  else await both(booking,'booking.requested',input.mode==='request'?'New session time request':'Complete payment to hold your session')
  return booking
}
export async function onConfirmed(b, { repeat = false } = {}) {
  if (repeat) {
    if (b.meeting?.noticePending) await queueMeeting(b)
    return
  }
  if(!b.meeting?.revision && process.env.DAILY_API_KEY)try{await (await import('./integrations.js')).roomFor(b)}catch{await Job.updateOne({key:'room:'+b.id},{$setOnInsert:{type:'room',payload:{bookingId:b.id},dueAt:new Date()}},{upsert:true})}
  await Thread.updateOne({mother:b.mother,expert:b.expert},{$max:{closesAt:new Date(+b.endAt+30*DAY)}},{upsert:true})
  if (b.meeting?.revision) await queueMeeting(b)
  else await both(b,'booking.confirmed','Session confirmed')
  for(const offset of [24*HOUR,15*MIN])if(+b.startAt-offset>Date.now())await Job.updateOne({key:`reminder:${b.id}:${offset}`},{$set:{type:'reminder',payload:{bookingId:b.id},dueAt:new Date(+b.startAt-offset)},$unset:{doneAt:1,lockedUntil:1,lastError:1},$setOnInsert:{attempts:0}},{upsert:true})
}
export async function confirmRequest(b,startAt,{chosenByMother=false}={}) {
  const service=await Service.findById(b.service);assert(service,'Service unavailable.',409)
  const busy=await googleBusy(service.expert,bookingDay(startAt))
  const updated=await transaction(async session=>{
    await lockParticipants(service.expert,b.mother,session)
    const current=await Booking.findById(b.id).session(session);assert(['requested','proposed'].includes(current.status)&&+current.request.expiresAt>Date.now(),'Request expired or already resolved.',409)
    // Once the expert proposes other times, only the mother can pick one, and only from that list.
    if(chosenByMother)assert(current.status==='proposed'&&current.proposals.some(x=>+x===+new Date(startAt)),'Choose one of the proposed slots.',409)
    else assert(current.status==='requested','You proposed other times, so the mother now chooses one of them.',409)
    const slot=await checkSlot(service,startAt,session,{motherId:b.mother,busy})
    const local=slot.startAt;const localHour=new Date(+local+330*MIN).getUTCHours();const windowRange={morning:[8,12],afternoon:[12,16],evening:[16,20]}[current.request.window];assert(chosenByMother||istDate(local)===current.request.date&&localHour>=windowRange[0]&&localHour<windowRange[1],'Accept a time on the requested date or propose alternatives.')
    const credit = current.payment.kind === 'credit'
    if (credit) assert((await Mother.updateOne({user:b.mother,credits:{$gt:0}},{$inc:{credits:-1}},{session})).modifiedCount,'Mother has no remaining credits.',409)
    else if(current.payment.kind!=='bypass')assert(['authorized','captured','mock_authorized'].includes(current.payment.status),'Payment authorization has not arrived. Ask the mother to complete checkout.',409)
    const confirmed = credit || current.payment.kind === 'bypass' || current.payment.captured
    const meet = hasMeetCalendar(slot.expert)
    try {
      const claimed = await Booking.findOneAndUpdate({
        _id: current.id, status: current.status, updatedAt: current.updatedAt,
        'request.expiresAt': { $gt: new Date() },
        'payment.captured': current.payment.captured ?? { $exists: false },
      }, { $set: {
        startAt: slot.startAt, endAt: slot.endAt, preferredDate: slot.startAt, dateKey: slot.dateKey, timeSlot: slot.timeSlot,
        reservedMinutes: slot.reservedMinutes, ...(meet ? { meeting: newMeeting() } : {}),
        status: confirmed ? 'confirmed' : 'held',
        ...(confirmed ? {} : { holdUntil: new Date(Date.now() + 10 * MIN) }),
        ...(credit ? {'payment.creditUsed': true, 'payment.captured': true, 'payment.status': 'credit_used'} : {}),
      }, ...(meet ? {} : { $unset: { meeting: 1 } }) }, { returnDocument: 'after', session })
      assert(claimed, 'Request already resolved. Refresh and retry.', 409)
      return claimed
    } catch (error) {
      // Transaction rollback restores credits.
      slotWriteError(error)
    }
  })
  if(updated.payment.kind==='paid'&&!updated.payment.captured){
    if (paymentMock() && String(updated.payment.paymentId).startsWith('mock_')) {
      await (await import('./payments.js')).processPayment({
        order_id: updated.payment.orderId, id: updated.payment.paymentId, status: 'captured',
        amount: Math.round(updated.payment.amount * 100), currency: 'INR',
      })
      return Booking.findById(updated.id)
    }
    else await razor(`/payments/${updated.payment.paymentId}/capture`,{amount:Math.round(updated.payment.amount*100),currency:'INR'})
  }
  if(updated.status==='confirmed')await onConfirmed(updated)
  return updated
}
export async function cancelBooking(b,by,reason) {
  assert(['held','requested','proposed','confirmed'].includes(b.status),'This booking can no longer be cancelled.',409)
  assert(String(reason||'').trim().length>=3,'A cancellation reason is required.')
  // After the start time only an administrator can cancel.
  assert(by==='admin'||!['held','confirmed'].includes(b.status)||!b.startAt||+b.startAt>Date.now(),'This session has already started, so it can no longer be cancelled.',409)
  const policy=cancellationPolicy(b,by)
  const current=await Booking.findOneAndUpdate({_id:b.id,status:b.status,'meeting.revision':b.meeting?.revision||{$exists:false}}, {...retireMeeting(b),$set:{...(b.meeting?.revision?{'meeting.state':'cancelled'}:{}),status:by==='admin'?'cancelled_by_admin':by==='expert'?'cancelled_by_expert':'cancelled_by_mother',cancel:{by,at:new Date(),reason:String(reason).slice(0,500)},'payment.refundFraction':policy.fraction,'payment.refundReason':String(reason).slice(0,500),'payment.refundState':policy.fraction>0?'pending':'not_applicable'},$unset:{'meeting.url':1,'meeting.noticePending':1}},{returnDocument: 'after'})
  assert(current,'Booking changed. Refresh and retry.',409)
  if(policy.goodwill)await Mother.updateOne({user:b.mother},{$inc:{goodwillInr:policy.goodwill}})
  await both(current,'booking.cancelled',by==='admin'?'Appointment cancelled by Garbhika':'Session cancelled')
  if(policy.fraction>0)await refundBooking(current,policy.fraction)
  return current
}
export async function refundBooking(b,fraction) {
  if(b.payment.refunded)return b
  if(b.payment.kind==='credit') {
    await transaction(async session=>{
      const claim=await Booking.updateOne({_id:b.id,'payment.refunded':{$ne:true}},{$set:{'payment.refunded':true,'payment.refundState':'processed'}},{session})
      if(claim.modifiedCount && b.payment.creditUsed && fraction>=0.5)await Mother.updateOne({user:b.mother},{$inc:{credits:1}},{session})
    })
  } else if(b.payment.captured && b.payment.paymentId) {
    if(!String(b.payment.paymentId).startsWith('mock_'))await razor(`/payments/${b.payment.paymentId}/refund`,{amount:Math.round(b.payment.amount*fraction*100),notes:{bookingId:b.id}},'POST','refund_'+b.id)
    await Booking.updateOne({_id:b.id},{$set:{'payment.refunded':true,'payment.refundState':'submitted','payment.refundedInr':b.payment.amount*fraction}})
  }else await Booking.updateOne({_id:b.id},{$set:{'payment.refundState':'not_captured'}})
  return Booking.findById(b.id)
}
export async function completeSession(filter) {
  const booking=await Booking.findOneAndUpdate({...filter,status:{$in:['confirmed','in_progress']},endAt:{$lte:new Date()}},{$set:{status:'completed'}},{returnDocument: 'after'})
  if(booking)await both(booking,'session.completed','Session completed')
  return booking
}
export const upcomingFor=expertId=>Booking.find({expert:expertId,status:{$in:['held','requested','proposed','confirmed','in_progress']},$or:[{endAt:{$gt:new Date()}},{endAt:null}]}).populate('mother','name').sort({startAt:1})
// Tell mothers when their expert stops (or starts again) being able to run their sessions.
export async function notifySessions(sessions,expertName,available) {
  for(const b of sessions)await alert(b.mother?._id||b.mother,available?'session.expert_available':'session.expert_unavailable',
    available?'Your session is going ahead':'Your expert is currently unavailable',
    available?`${expertName} is available again. Your session goes ahead as planned.`:`${expertName} is currently unavailable. Our team will contact you to move or cancel your session.`,
    {bookingId:b.id})
}
export const sessionSummary=b=>({_id:b.id,motherName:b.mother?.name||b.name,startAt:b.startAt||null,status:b.status})
export async function recalculateRating(expertId) {
  const [avg]=await Review.aggregate([{$match:{expert:expertId,status:'visible'}},{$group:{_id:null,rating:{$avg:'$stars'},count:{$sum:1}}}])
  await Expert.updateOne({user:expertId},{$set:{rating:avg?.rating||0,reviewCount:avg?.count||0}})
}
