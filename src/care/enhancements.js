import {completeProfileQuery,profileCompletion,publicPhotoPath} from './profile-completion.js'
import {bookingReadiness} from './bookability.js'
import {canHoldCalls} from './google.js'
import {scheduledOn,scheduleLabel} from './schedules.js'
import {weeklyAdherence as adherence} from './schedules.js'
import { Router } from 'express'
import {loadCarePolicy} from './configuration.js'
import {googleStatus,googleSignInEnabled,googleMeetEnabled,googleSignInConfigured,googleMeetConfigured} from '../config/features.js'
import mongoose from 'mongoose'
import User from '../models/User.js'
import Booking from '../models/Booking.js'
import AuditLog from '../models/AuditLog.js'
import { requireAuth, requireRole, requireExpertWorkspaceRead, isReadOnlyExpert, requireAdminAccess, requireRecentAuth } from '../middleware/auth.js'
import { accountLimit } from '../middleware/limits.js'
import { assert, clean } from '../utils/validation.js'
import { Mother, Expert, Service, Availability, Note, Task, TaskCheck, Journal, LiveNote, RefundRequest, Settings, Payout, Thread, Group, AccessLog, CommunityPost, Message, Job } from './models.js'
import { requireMotherBookingProfile } from './mother-profile.js'
import { alert, slotsFor, refundBooking, transaction, motherFor, createBooking, activeExpertIds } from './booking.js'
import { cancellationPolicy, DAY, istDate } from './policy.js'
import { encrypt, decrypt } from './security.js'
import { sharedHealth } from './health.js'
import { paymentsConfigured, unpaidBlocked } from './integrations.js'
const router=Router()
const mother=[requireAuth,requireRole('mother')], expert=[requireAuth,requireRole('expert')], admin=[requireAuth,requireAdminAccess]
const id=value=>{assert(mongoose.isValidObjectId(value),'Invalid identifier.');return value}
async function audit(req,action,target,before,after,reason){await AuditLog.create({actor:req.user.id,actorEmail:req.user.email,action,resource:'care',resourceId:String(target),details:{before,after,reason}})}
async function eligible(expertId,motherId){assert(await Booking.exists({expert:expertId,mother:motherId,status:{$in:['confirmed','in_progress','completed']}}),'An eligible client booking is required.',403)}
export {weeklyAdherence as adherence} from './schedules.js'
async function planFor(motherId,expertId){const items=await Task.find({mother:motherId,...(expertId?{expert:expertId}:{})}).populate('expert','name'),checks=await TaskCheck.find({mother:motherId,date:{$gte:istDate(new Date(Date.now()-7*DAY))}});return {items:items.map(t=>({...t.toObject(),dueToday:scheduledOn(t,istDate()),scheduleLabel:scheduleLabel(t)})),checks,adherence:adherence(items,checks)}}
router.get('/me/care-plan',...mother,async(req,res)=>res.json(await planFor(req.user.id)))
router.get('/expert/clients/:id',requireAuth,requireExpertWorkspaceRead,async(req,res)=>{
 const motherId=id(req.params.id);await eligible(req.user.id,motherId)
 if(isReadOnlyExpert(req.user))return res.json({
  user:await User.findById(motherId).select('name'),
  bookings:await Booking.find({expert:req.user.id,mother:motherId}).select('startAt status').sort({startAt:-1}),
  readOnly:true
 })
 let health=null;try{health=await sharedHealth(req.user,motherId)}catch(e){if(![403,404].includes(e.status))throw e}
 const plan=await planFor(motherId,req.user.id)
 res.json({user:await User.findById(motherId).select('name email'),health,tasks:plan.items,adherence:plan.adherence,bookings:await Booking.find({expert:req.user.id,mother:motherId}).populate('service','title').select('-request.noteCipher -notes').sort({startAt:-1})})
})
router.get('/bookings/:id/note',...expert,async(req,res)=>{
 const b=await Booking.findOne({_id:id(req.params.id),expert:req.user.id});assert(b,'Booking not found.',404)
 const note=await Note.findOne({booking:b.id}).select('+privateCipher');await AccessLog.create({actor:req.user.id,mother:b.mother,resource:'note'})
 res.json({note:note?{...note.toObject(),privateNotes:decrypt(note.privateCipher,''),privateCipher:undefined,versions:undefined}:null})
})
router.patch('/notes/:id',...expert,async(req,res,next)=>{
 const n=await Note.findOne({_id:id(req.params.id),expert:req.user.id});assert(n,'Note not found.',404)
 req.url='/bookings/'+n.booking+'/note';req.method='POST';next()
})
router.get('/bookings/:id/live-notes',...expert,async(req,res)=>{
 const b=await Booking.findOne({_id:id(req.params.id),expert:req.user.id});assert(b,'Booking not found.',404)
 const draft=await LiveNote.findOne({booking:b.id}).select('+cipher');let health=null
 try{health=await sharedHealth(req.user,b.mother)}catch(e){if(![403,404].includes(e.status))throw e}
 res.json({text:decrypt(draft?.cipher,''),health})
})
router.put('/bookings/:id/live-notes',...expert,async(req,res)=>{
 const b=await Booking.findOne({_id:id(req.params.id),expert:req.user.id,status:{$in:['confirmed','in_progress','completed']}});assert(b,'Booking not found.',404)
 assert(typeof req.body.text==='string'&&req.body.text.length<=10000,'Live notes must be at most 10,000 characters.')
 await LiveNote.updateOne({booking:b.id},{$set:{expert:req.user.id,cipher:encrypt(req.body.text)}},{upsert:true});res.json({ok:true})
})
router.get('/expert/payouts',...expert,async(req,res)=>{const page=Math.max(1,Number(req.query.page)||1),limit=Math.min(100,Math.max(1,Number(req.query.limit)||25));res.json({items:await Payout.find({expert:req.user.id}).sort({createdAt:-1}).skip((page-1)*limit).limit(limit),page,limit,total:await Payout.countDocuments({expert:req.user.id})})})
router.get('/admin/experts/:id/verification',...admin,async(req,res)=>{
 const e=await Expert.findById(id(req.params.id)).populate('user','name email status');assert(e,'Expert not found.',404);res.json({profile:e})
})
router.post('/bookings/:id/refund-request',...mother,accountLimit('refund-request'),async(req,res)=>{
 const b=await Booking.findOne({_id:id(req.params.id),mother:req.user.id});assert(b,'Booking not found.',404)
 assert(['credit','paid'].includes(b.payment?.kind)&&b.payment?.captured&&!b.payment.refunded,'No refundable payment or used credit exists for this session.',409)
 assert(clean(req.body.reason).length>=3,'Provide a refund reason.')
 assert(+new Date(b.endAt||b.createdAt)>Date.now()-30*DAY,'Refund requests must be made within 30 days of the session.',409)
 let request;try{request=await RefundRequest.create({booking:b.id,mother:req.user.id,reason:clean(req.body.reason).slice(0,1000)})}catch(e){if(e.code!==11000)throw e;assert(false,'A refund request already exists for this booking.',409)}
 for(const u of await User.find({role:{$in:['admin','superadmin']},status:'active'}))await alert(u.id,'refund.requested','Refund request received','Review the refund policy and reason.',{refundRequestId:request.id})
 res.status(201).json({request})
})
router.get('/me/refund-requests',...mother,async(req,res)=>res.json({items:await RefundRequest.find({mother:req.user.id}).sort({createdAt:-1})}))
router.get('/admin/care/refund-requests',...admin,async(req,res)=>{
 const items=await RefundRequest.find({}).populate('mother','name').populate('booking','startAt status payment expertName').sort({createdAt:-1}).limit(100)
 res.json({items:items.map(r=>({...r.toObject(),policy:r.booking?cancellationPolicy(r.booking,'mother'):null}))})
})
router.post('/admin/refund-requests/:id/decision',...admin,requireRecentAuth,async(req,res)=>{
 assert(['approved','denied'].includes(req.body.status)&&clean(req.body.reason).length>=3,'Decision and reason are required.')
 const r=await RefundRequest.findById(id(req.params.id));assert(r?.status==='pending','Pending request not found.',409)
 const b=await Booking.findById(r.booking);assert(b,'Booking not found.',404)
 const fraction=Number(req.body.fraction||1);assert([.5,1].includes(fraction),'Choose full or 50% refund.')
 assert(req.body.status!=='approved'||req.user.role==='superadmin'||b.payment.kind==='credit'||b.payment.amount*fraction<=5000,'Refunds above INR 5,000 require superadmin.',403)
 // Persist the decision and pending refund atomically. The existing worker retries provider failures.
 await transaction(async session=>{
  const claim=await RefundRequest.updateOne({_id:r.id,status:'pending'},{$set:{status:req.body.status,decisionReason:clean(req.body.reason),decidedBy:req.user.id,decidedAt:new Date()}},{session});assert(claim.modifiedCount,'Request already decided.',409)
  if(req.body.status==='approved'){assert(!b.payment.refunded,'Payment already refunded.',409);await Booking.updateOne({_id:b.id},{$set:{'payment.refundFraction':fraction,'payment.refundReason':clean(req.body.reason),'payment.refundState':'pending'}},{session})}
 })
 await audit(req,'refund.'+req.body.status,r.id,{status:'pending'},{status:req.body.status,fraction},req.body.reason)
 if(req.body.status==='approved'){if(b.status==='confirmed'&&+new Date(b.startAt)>Date.now())await Booking.updateOne({_id:b.id,status:'confirmed'},{$set:{status:'cancelled_by_admin',cancel:{by:'admin',at:new Date(),reason:clean(req.body.reason)}}});await refundBooking(b,fraction);if(b.payoutId)await audit(req,'refund.after_payout',b.id,{payoutId:b.payoutId},{fraction},'Booking was already included in an expert payout; adjust manually.')}
 await alert(r.mother,'refund.decided','Refund request updated',clean(req.body.reason));res.json({ok:true})
})
// Every verified expert, then how many of them visitors can actually see and book.
async function verifiedExpertCounts(active){
 const verified={'verification.status':'approved',user:{$in:active}},listed={...verified,...completeProfileQuery()}
 return {experts:await Expert.countDocuments(verified),expertsOnWebsite:await Expert.countDocuments(listed),expertsAccepting:await Expert.countDocuments({...listed,accepting:true})}
}
router.get('/admin/care/overview',...admin,async(req,res)=>{
 const rows=await Booking.find({mother:{$exists:true}}).populate('service','title').select('status mode payment service').lean()
 const paid=rows.filter(b=>b.payment?.captured&&b.payment.kind==='paid'),requests=rows.filter(b=>b.mode==='request')
 const terminal=rows.filter(b=>['completed','no_show_mother','no_show_expert'].includes(b.status))
 const byService={};for(const b of rows){const k=b.service?.title||'Consultation';byService[k]=(byService[k]||0)+1}
 const gmv=paid.reduce((s,b)=>s+b.payment.amount,0),refundsInr=paid.reduce((s,b)=>s+(b.payment.refundedInr||0),0)
 const active=await activeExpertIds(),dead=['expired','declined','cancelled','cancelled_by_mother','cancelled_by_expert','cancelled_by_admin']
 const {Review}=await import('./models.js')
 const queue={
  reportedReviews:await Review.countDocuments({reportReason:{$exists:true,$ne:''}}),
  reportedMessages:await Message.countDocuments({reported:true}),
  reportedPosts:await CommunityPost.countDocuments({'reports.0':{$exists:true},status:'visible'}),
  pendingDocuments:await Expert.countDocuments({'verification.status':'approved','verification.documents.status':'pending'}),
  affectedSessions:await Booking.countDocuments({status:{$in:['held','requested','proposed','confirmed','in_progress']},expert:{$exists:true,$nin:active},$or:[{endAt:{$gt:new Date()}},{endAt:null}]}),
  unfinishedSessions:await Booking.countDocuments({status:{$in:['confirmed','in_progress']},endAt:{$ne:null,$lte:new Date()}}),
 }
 const payoutRows=await Payout.find().select('gross fee');const netRevenue=payoutRows.reduce((s,p)=>s+p.fee,0)
 res.json({mothers:await User.countDocuments({role:{$in:['user','mother']},status:'active'}),...await verifiedExpertCounts(active),sessions:rows.filter(b=>!dead.includes(b.status)).length,gmv,refundsInr,netRevenue,byService,confirmRate:requests.length?Math.round(requests.filter(b=>['confirmed','in_progress','completed'].includes(b.status)).length/requests.length*100):0,noShowRate:terminal.length?Math.round(terminal.filter(b=>b.status.startsWith('no_show')).length/terminal.length*100):0,pendingExperts:await Expert.countDocuments({'verification.status':'pending'}),pendingRequests:requests.filter(b=>['requested','proposed'].includes(b.status)).length,refunds:await RefundRequest.countDocuments({status:'pending'}),...queue})
})
// The two Google switches: sign-in with Google, and Google Calendar with Meet.
router.put('/admin/care/settings/google',...admin,requireRole('superadmin'),requireRecentAuth,async(req,res)=>{
 const {signIn,meet}=req.body
 assert([signIn,meet].every(v=>v===undefined||typeof v==='boolean')&&(signIn!==undefined||meet!==undefined),'Choose on or off.')
 assert(signIn!==true||googleSignInConfigured(),'Add GOOGLE_SIGN_IN_CLIENT_ID to the server settings first, then switch this on.',409)
 assert(meet!==true||googleMeetConfigured(),'Add GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REDIRECT_URI to the server settings first, then switch this on.',409)
 await loadCarePolicy(true)
 const old={signIn:googleSignInEnabled(),meet:googleMeetEnabled()},value={...old,...(signIn===undefined?{}:{signIn}),...(meet===undefined?{}:{meet})}
 await Settings.updateOne({key:'googleFeatures'},{$set:{value}},{upsert:true});await loadCarePolicy(true)
 // Sessions still waiting for a Meet link move to the built-in call straight away.
 if(old.meet&&!value.meet)await Job.updateMany({type:'meet',doneAt:null},{$set:{dueAt:new Date()}})
 await audit(req,'settings.google','googleFeatures',old,value,clean(req.body.reason)||'Google switch changed')
 res.json({google:googleStatus()})
})
router.put('/admin/care/settings',...admin,requireRole('superadmin'),requireRecentAuth,async(req,res)=>{
 const {key,value}=req.body
 assert(['payoutTdsPct','supportEmail','defaultCommissionPct','bookingDefaults','redFlags','plans'].includes(key),'Unsupported setting.')
 if(key==='payoutTdsPct')assert(Number.isFinite(Number(value))&&value>=0&&value<=30,'TDS must be 0–30%.')
 if(key==='defaultCommissionPct')assert(Number.isFinite(Number(value))&&value>=0&&value<=50,'Commission must be 0–50%.')
 if(key==='supportEmail')assert(typeof value==='string'&&/^\S+@\S+\.\S+$/.test(value),'Enter a valid email.')
 if(key==='redFlags')assert(Array.isArray(value)&&value.length>0&&value.length<=30&&value.every(v=>typeof v==='string'&&v.trim().length>1&&v.length<=80),'Enter 1–30 symptom names.')
 if(key==='bookingDefaults'){assert(value&&typeof value==='object','Provide booking rules.');for(const [k,min,max] of [['bufferMin',0,120],['minNoticeH',0,168],['windowDays',1,90],['maxPerDay',1,24]])assert(Number.isInteger(value[k])&&value[k]>=min&&value[k]<=max,'Invalid '+k)}
 if(key==='plans'){assert(value&&Object.keys(value).length===3,'Provide all three plans.');for(const k of ['sanctuary','village','premium'])assert(value[k]&&typeof value[k].name==='string'&&value[k].name.length<=80&&Number.isInteger(value[k].price)&&value[k].price>=0&&Number.isInteger(value[k].credits)&&value[k].credits>=0,'Invalid plan '+k);assert(value.sanctuary.price===0&&value.sanctuary.credits===0,'Sanctuary must remain free.');assert(process.env.NODE_ENV==='development'&&process.env.CARE_MOCK_PAYMENTS==='true','Live membership prices must be changed in Razorpay first and reconciled with configured plan IDs.',409)}
 const old=await Settings.findOne({key});await Settings.updateOne({key},{$set:{value}},{upsert:true});await loadCarePolicy(true);await audit(req,'settings.update',key,old?.value,value,clean(req.body.reason)||'Superadmin policy update');res.json({ok:true})
})
router.put('/expert/bank',...expert,async(req,res)=>{
 const b=req.body;assert(clean(b.accountName).length>=2&&/^\d{4}$/.test(b.accountLast4||'')&&/^[A-Z]{4}0[A-Z0-9]{6}$/.test(b.ifsc||''),'Enter account holder, last four digits and valid IFSC. Full bank details are collected by the payout provider.')
 await Expert.updateOne({user:req.user.id},{$set:{'bank.accountName':clean(b.accountName),'bank.accountLast4':b.accountLast4,'bank.ifsc':b.ifsc}});res.json({ok:true})
})
router.post('/groups/:id/leave',...mother,async(req,res)=>{
 const group=await Group.findOne({_id:id(req.params.id),'registrations.mother':req.user.id,startAt:{$gt:new Date()}});assert(group,'Upcoming registration not found.',404)
 const {GroupRegistration}=await import('./models.js');const r=await GroupRegistration.findOne({group:group.id,mother:req.user.id,status:'confirmed'});assert(!r?.amount,'Contact support for a paid group cancellation and refund.',409)
 await transaction(async session=>{await Group.updateOne({_id:group.id},{$pull:{registrations:{mother:req.user.id}}},{session});if(r)await GroupRegistration.updateOne({_id:r.id},{$set:{status:'expired'}},{session})});res.json({ok:true})
})
router.get('/expert/attention',...expert,async(req,res)=>{
 const me=req.user.id,items=[],now=new Date()
 const profile=await Expert.findOne({user:me}).select('safetyOnCall')
 // Messages flagged for safety: the expert in the chat always sees them; the on-call expert sees all of them.
 const mine=profile?.safetyOnCall?null:await Thread.find({expert:me}).distinct('_id')
 const flaggedMessages=await Message.find({safetyFlag:true,reported:true,createdAt:{$gte:new Date(+now-7*DAY)},...(mine?{thread:{$in:mine}}:{})}).select('thread createdAt').sort({createdAt:-1}).limit(20)
 for(const msg of flaggedMessages){
  const t=await Thread.findById(msg.thread).populate('mother','name email notificationPhone').populate('expert','name')
  if(!t?.mother)continue
  const record=await Mother.findOne({user:t.mother._id}).select('notificationPhone'),phone=record?.notificationPhone||t.mother.notificationPhone
  items.push({kind:'safety',urgent:true,title:'Urgent message needs a safety check',detail:`${t.mother.name} · chat with ${t.expert?.name||'an expert'}`,contact:[phone,t.mother.email].filter(Boolean).join(' · '),at:msg.createdAt,ownChat:String(t.expert?._id)===me})
  await AccessLog.create({actor:me,mother:t.mother._id,resource:'safety-alert'})
 }
 const clientIds=await Booking.find({expert:me,status:{$in:['confirmed','in_progress','completed']}}).distinct('mother')
 // Flag status only. Journal text is available exclusively through consent-checked client details.
 const consenting=await Mother.find({user:{$in:clientIds},'consents.shareMedical':true}).distinct('user')
 const coached=await Mother.find({coach:me}).distinct('user')
 const clients=new Set(clientIds.map(String))
 const flagged=await Journal.find({redFlag:true,followedUpBy:{$ne:me},date:{$gte:istDate(new Date(+now-30*DAY))},$or:[{mother:{$in:consenting},shared:true},{mother:{$in:coached}}]}).select('mother date').populate('mother','name').sort({date:-1}).limit(50)
 for(const j of flagged){
  if(!j.mother)continue
  items.push({kind:'checkin',urgent:true,title:'Urgent symptom check-in',detail:`${j.mother.name} · ${j.date}`,motherId:j.mother._id,journalId:j._id,client:clients.has(String(j.mother._id))})
  await AccessLog.create({actor:me,mother:j.mother._id,resource:'journal'})
 }
 for(const b of await Booking.find({expert:me,status:{$in:['confirmed','in_progress']},endAt:{$ne:null,$lte:now}}).select('mother name endAt').populate('mother','name').sort({endAt:1}).limit(50))
  items.push({kind:'complete',title:'Session waiting to be marked complete',detail:`${b.mother?.name||b.name} · ${istDate(b.endAt)}`,bookingId:b.id})
 for(const b of await Booking.find({expert:me,status:'completed',endAt:{$lte:new Date(+now-DAY)}}).select('mother name endAt').populate('mother','name').sort({endAt:-1}).limit(100))
  if(!await Note.exists({booking:b.id,status:'published'}))items.push({kind:'note',title:'Session note overdue',detail:`${b.mother?.name||b.name} · ${istDate(b.endAt)} · publish it to release the payout`,bookingId:b.id,motherId:b.mother?._id})
 const a=await Availability.findOne({expert:me});if(!a?.weekly?.length)items.push({kind:'availability',title:'No weekly availability',detail:'Add open hours in Calendar.'})
 res.json({items})
})
router.post('/expert/attention/:id/followed-up',...expert,async(req,res)=>{
 const me=req.user.id,j=await Journal.findById(id(req.params.id));assert(j?.redFlag,'Check-in not found.',404)
 const coached=await Mother.exists({user:j.mother,coach:me})
 const shared=j.shared&&await Mother.exists({user:j.mother,'consents.shareMedical':true})&&await Booking.exists({expert:me,mother:j.mother,status:{$in:['confirmed','in_progress','completed']}})
 assert(coached||shared,'This client is not in your care.',403)
 await Journal.updateOne({_id:j.id},{$addToSet:{followedUpBy:me},$set:{followedUpAt:new Date()}})
 await audit(req,'care.follow_up',j.id,null,{mother:String(j.mother)},'Urgent check-in followed up')
 res.json({ok:true})
})
/** Runs `work` over every item, a few at a time, and keeps the results in their original order. */
async function mapLimited(items, size, work) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await work(items[index]) }
  }))
  return results
}
/** Resolves with the promise, or rejects once the deadline has passed. */
function before(deadline, promise) {
  let timer
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Availability took too long.')), Math.max(0, deadline - Date.now())) })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}
// "Next available" is only a hint on the directory, and working it out for every expert is the costly part
// of the page. It is kept for half a minute; booking always checks the chosen slot again.
const nextSlotCache = new Map()
function nextSlot(expertId, serviceId, from, to) {
  const key = [expertId, serviceId, from, to].join(':')
  const known = nextSlotCache.get(key)
  if (known && known.until > Date.now()) return known.value
  const value = slotsFor(expertId, serviceId, from, to, { limit: 1 }).then(slots => slots[0]?.startAt || null)
  nextSlotCache.set(key, { until: Date.now() + 30000, value })
  value.catch(() => nextSlotCache.delete(key))
  if (nextSlotCache.size > 2000) nextSlotCache.delete(nextSlotCache.keys().next().value)
  return value
}
router.get('/experts', async (req, res) => {
  const filter = { 'verification.status': 'approved', ...completeProfileQuery() }
  if (req.query.service) filter.user = { $in: await Service.distinct('expert', { type: req.query.service, active: true }) }
  // A suspended or re-reviewed account must not be listed, whatever its profile says.
  filter.$and = [...(filter.$and || []), { user: { $in: await User.find({ role: 'expert', status: 'active' }).distinct('_id') } }]
  const requestedPage = Number(req.query.page)
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1
  const limit = Math.max(1, Math.min(100, Math.trunc(Number(req.query.limit) || 25)))
  if (req.query.date) assert(/^\d{4}-\d{2}-\d{2}$/.test(req.query.date) && Number.isFinite(Date.parse(req.query.date)), 'Invalid date.')
  const includeAvailability = req.query.includeAvailability !== 'false'
  const [profiles, total] = await Promise.all([
    Expert.find(filter).select('+googleCipher').sort({ createdAt: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).populate('user', 'name status').lean(),
    Expert.countDocuments(filter),
  ])

  const expertIds = profiles.filter(profile => profile.user).map(profile => profile.user._id)
  const [services, availability] = await Promise.all([
    Service.find({ expert: { $in: expertIds }, active: true }).lean(),
    Availability.find({ expert: { $in: expertIds } }).lean(),
  ])
  const servicesByExpert = new Map()
  for (const service of services) {
    const key = String(service.expert)
    if (!servicesByExpert.has(key)) servicesByExpert.set(key, [])
    servicesByExpert.get(key).push(service)
  }
  const availabilityByExpert = new Map(availability.map(row => [String(row.expert), row]))
  const from = req.query.date || istDate()
  const to = req.query.date || istDate(new Date(Date.now() + 7 * DAY))
  const listed = profiles.filter(e => e.user && profileCompletion(e).complete)
  // Each expert's calendar is a call to an outside service, so several are checked at once. One that is
  // very slow is left without a "next available" time instead of holding up the whole directory.
  const deadline = Date.now() + 4000
  const items = await mapLimited(listed, 8, async e => {
    const key = String(e.user._id)
    const offered = servicesByExpert.get(key) || []
    const readiness = bookingReadiness(e, e.user, offered, availabilityByExpert.get(key), Date.now(), canHoldCalls(e))
    let nextAvailable = null
    if (includeAvailability && readiness.listed && readiness.modes.instant) {
      for (const service of offered) {
        if (req.query.service && service.type !== req.query.service) continue
        try {
          service.nextAvailable = await before(deadline, nextSlot(e.user._id, service._id, from, to))
          if (service.nextAvailable && (!nextAvailable || service.nextAvailable < nextAvailable)) nextAvailable = service.nextAvailable
        } catch {
          // One expert's calendar failure should leave the directory available.
        }
      }
    }
    return {
      _id: e._id, user: { _id: e.user._id, name: e.user.name }, headline: e.headline, bio: e.bio,
      city: e.city, languages: e.languages, yearsExp: e.yearsExp, photoUrl: publicPhotoPath(e), rating: e.rating,
      reviewCount: e.reviewCount, isCoach: e.isCoach, accepting: e.accepting === true, serviceTypes: e.serviceTypes || [],
      services: offered, nextAvailable, bookable: readiness.listed, bookingModes: readiness.modes,
      unavailableReasons: readiness.checks.filter(check => !check.done).map(check => check.label),
      verification: { status: 'approved' },
    }
  })
  res.set('Cache-Control', 'no-store').json({
    ...(includeAvailability ? { experts: items } : {}), items, page, limit, total,
    // While blocked, the screens still offer session credits and say that online payment is not available.
    paymentRequired: paymentsConfigured() || unpaidBlocked(),
    paymentUnavailable: unpaidBlocked(),
  })
})
router.get('/community/posts',...mother,async(req,res)=>{
 const page=Math.max(1,Number(req.query.page)||1),limit=25
 res.json({items:await CommunityPost.find({status:'visible'}).select('-reports').populate('author','name').sort({createdAt:-1}).skip((page-1)*limit).limit(limit),page,limit,total:await CommunityPost.countDocuments({status:'visible'})})
})
router.post('/community/posts',...mother,accountLimit('community-post'),async(req,res)=>{assert(clean(req.body.body).length>=3&&clean(req.body.body).length<=3000,'Post must contain 3–3000 characters.');res.status(201).json({post:await CommunityPost.create({author:req.user.id,body:clean(req.body.body)})})})
router.post('/community/posts/:id/report',...mother,accountLimit('report'),accountLimit('report-hour'),async(req,res)=>{assert(clean(req.body.reason).length>=3,'Provide a reason.');const p=await CommunityPost.findOne({_id:id(req.params.id),status:'visible'});assert(p,'Post not found.',404);assert(!p.reports.some(r=>String(r.user)===req.user.id),'Already reported.',409);p.reports.push({user:req.user.id,reason:clean(req.body.reason).slice(0,500)});await p.save();res.json({ok:true})})
router.get('/admin/care/community-reports',...admin,async(req,res)=>res.json({items:await CommunityPost.find({'reports.0':{$exists:true},status:'visible'}).populate('author','name').sort({createdAt:-1}).limit(100)}))
router.patch('/admin/community/posts/:id',...admin,async(req,res)=>{
 assert(['visible','removed'].includes(req.body.status)&&clean(req.body.reason).length>=3,'Decision and reason are required.')
 const p=await CommunityPost.findById(id(req.params.id));assert(p,'Post not found.',404);const before=p.status;p.status=req.body.status;p.moderationReason=clean(req.body.reason);p.reports=[];await p.save()
 await audit(req,'community.moderated',p.id,before,p.status,req.body.reason);await alert(p.author,'community.moderated','Community moderation update',clean(req.body.reason));res.json({ok:true})
})
router.get('/me/welcome-call',...mother,async(req,res)=>{
 const m=await motherFor(req.user);let service=null
 if(m.coach&&!m.welcomeUsedAt)service=await Service.findOne({expert:m.coach,type:'guidance',active:true})
 res.json({used:!!m.welcomeUsedAt,coachId:m.coach,service,available:!!service})
})
router.post('/me/welcome-call',...mother,async(req,res)=>{
 const m=await requireMotherBookingProfile(req.user);assert(m.coach&&!m.welcomeUsedAt,'A welcome call is unavailable or already used.',409)
 const service=await Service.findOne({expert:m.coach,type:'guidance',active:true});assert(service,'Your coach must publish a guidance service first.',409)
 const booking=await createBooking(req.user,{serviceId:service.id,mode:'instant',paymentKind:'welcome',startAt:req.body.startAt,reason:'Welcome consultation',acceptedTerms:true},{welcome:true})
 res.status(201).json({booking})
})
export default router
