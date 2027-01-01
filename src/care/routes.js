import {profileCompletion,assertCompleteProfile,incompleteProfileError} from './profile-completion.js'
import { guardPassword } from '../services/login-throttle.js'
import {resolveUser} from '../middleware/auth.js'
import { newMeeting, retireMeeting } from './booking-meet.js'
import { googleBusy, hasMeetCalendar, canHoldCalls } from './google.js'
import { slotWriteError } from './booking-slots.js'
import {applicationChecklist} from './onboarding.js'
import {scheduledOn,scheduleLabel} from './schedules.js'
import {bookingReadiness} from './bookability.js'
import {hasAdminPermission} from '../services/admin-permissions.js'
import {credentialBlock,applicationDocumentSpecs,matchesApplicationDocument,expertServiceTypes} from './credentials.js'
import {loadCarePolicy} from './configuration.js'
import {googleStatus} from '../config/features.js'
import { Router } from 'express'
import { emitUser, disconnectUser } from './realtime.js'
import { assertNewPassword } from '../services/passwords.js'
import { securityEvent } from '../services/security-log.js'
import { accountLimit } from '../middleware/limits.js'
import mongoose from 'mongoose'
import User from '../models/User.js'
import { challengeFor, developmentBypass, issueOtp } from '../services/verification.js'
import Booking from '../models/Booking.js'
import Inquiry from '../models/Inquiry.js'
import AuditLog from '../models/AuditLog.js'
import { requireAuth,requireRole,requireExpertWorkspaceRead,requireWritableWorkspace,isReadOnlyExpert,requireAdminAccess,requireRecentAuth,assertRecentAuth } from '../middleware/auth.js'
import { assert,clean,passwordOk,validEmail,safeUser } from '../utils/validation.js'
import { Refresh,Mother,Expert,Service,Availability,Note,Task,TaskCheck,Journal,Thread,Message,Group,Review,Subscription,Payout,Notification,AccessLog,Settings,CareTemplate,Document,GroupRegistration } from './models.js'
import { encrypt,decrypt } from './security.js'
import { isMother,isAdmin,plans,services,redFlags,DAY,HOUR,MIN,istDate,pregnancy,payoutFor,validDate } from './policy.js'
import { motherFor,createBooking,slotsFor,availabilityFor,confirmRequest,cancelBooking,refundBooking,transaction,alert,both,checkSlot,onConfirmed,lockParticipants,bookingDay,findCoach,activeExpertIds,completeSession,upcomingFor,notifySessions,sessionSummary,recalculateRating } from './booking.js'
import { createSubscription,mockPayment } from './payments.js'
import { paymentMock,razor } from './integrations.js'
import { joinToken } from './video.js'
import { notesFor } from './health.js'
import { answerAsNewSignup } from '../services/signup-decoy.js'
const router=Router()
const auth=[requireAuth],mother=[requireAuth,requireRole('mother')],expert=[requireAuth,requireRole('expert')],admin=[requireAuth,requireAdminAccess]
const expertRead=[requireAuth,requireExpertWorkspaceRead]
const wholeYears=v=>(typeof v==='number'||typeof v==='string'&&v.trim()!=='')&&Number.isInteger(Number(v))&&Number(v)>=0&&Number(v)<=80
const id=(value)=>{assert(mongoose.isValidObjectId(value),'Invalid identifier.');return value}
const page=req=>({page:Math.max(1,Number(req.query.page)||1),limit:Math.max(1,Math.min(100,Number(req.query.limit)||25))})
async function list(res,model,filter,req,populate,select,project){const p=page(req),q=model.find(filter).sort({createdAt:-1}).skip((p.page-1)*p.limit).limit(p.limit);if(populate)q.populate(populate);if(select)q.select(select);const rows=await q;res.json({items:project?rows.map(project):rows,...p,total:await model.countDocuments(filter)})}
async function audit(req,action,target,before,after,reason){await AuditLog.create({actor:req.user.id,actorEmail:req.user.email,action,resource:'care',resourceId:String(target),details:{before,after,reason}})}
async function ownBooking(req){const b=await Booking.findById(id(req.params.id));assert(b,'Booking not found.',404);assert(String(b.mother||b.user)===req.user.id||String(b.expert)===req.user.id||isAdmin(req.user),'Booking not found.',404);return b}
async function expertClient(req,motherId){assert(await Booking.exists({expert:req.user.id,mother:id(motherId),status:{$in:['confirmed','in_progress','completed']}}),'No eligible booking with this client.',403)}
router.get('/care/config',async(_req,res)=>{await loadCarePolicy();return res.json({plans,services,redFlags,mockPayments:paymentMock(),videoConfigured:!!process.env.DAILY_API_KEY,keyId:process.env.RAZORPAY_KEY_ID,timezone:'Asia/Kolkata'})})
router.get('/experts/:id/slots',async(req,res)=>{
 const expertId=id(req.params.id),serviceId=id(req.query.serviceId),viewer=await resolveUser(req)
 const existingClient=!!viewer&&!!await Booking.exists({mother:viewer.id,expert:expertId,service:serviceId,status:'confirmed',rescheduled:{$ne:true},startAt:{$gt:new Date()}})
 res.json({items:await slotsFor(expertId,serviceId,req.query.from,req.query.to,{existingClient})})
})
router.post('/expert/apply',async(req,res)=>{
 const b=req.body;assert(clean(b.name).length>=2&&validEmail(b.email)&&passwordOk(b.password),'Enter a valid name, email and password (8–72 bytes).')
 assert(b.acceptTerms===true,'Accept the expert terms and privacy policy.')
 assert(clean(b.headline)&&clean(b.city)&&Array.isArray(b.languages)&&b.languages.some(x=>clean(x)),'Professional role, city and languages are required.')
 assert(clean(b.registration).length>=3&&wholeYears(b.yearsExp),'Registration and experience are required.')
 assert(clean(b.bio)&&clean(b.bio).length<=2000,'Add a professional biography of up to 2,000 characters.')
 assert(Array.isArray(b.serviceTypes)&&b.serviceTypes.length>0&&b.serviceTypes.length<=expertServiceTypes.length&&b.serviceTypes.every(type=>expertServiceTypes.includes(type)),'Select one or more valid services you are qualified to provide.')
 const email=clean(b.email).toLowerCase()
 const existing=await User.findOne({email}).select('+passwordHash')
 const duplicate='An account with this email already exists. Sign in to continue if you already started an expert application.'
 // Only an application that was started and not finished can be taken up again, with its own password.
 let resume=false
 if(existing?.role==='expert' && existing.status==='pending' && !await Expert.exists({user:existing.id}))
   resume=await guardPassword(req,'user:'+email,()=>existing.verifyPassword(b.password)).catch(error=>{if(error.status===429)return false;throw error})
 if(!resume)await assertNewPassword(b.password,{context:[email,clean(b.name)]})
 // Any other existing account is answered like a new one, so this form does not reveal who is registered.
 const taken=()=>answerAsNewSignup(res,{email,password:b.password,failedMessage:'Your details are saved, but the verification email could not be sent. Use Resend code to try again.'})
 if(existing&&!resume)return taken()
 const passwordHash=existing?null:await User.hashPassword(b.password)
 const defaults=(await Settings.findOne({key:'bookingDefaults'}))?.value||{}
 const commissionPct=Number((await Settings.findOne({key:'defaultCommissionPct'}))?.value??20)
 const user=await transaction(async session=>{
   let account=existing?await User.findOne({_id:existing.id,status:'pending',role:'expert'}).session(session):null
   if(existing) assert(account&&!await Expert.exists({user:account.id}).session(session),duplicate,409)
   else [account]=await User.create([{name:clean(b.name),email,passwordHash,role:'expert',status:'pending',emailVerified:false}],{session})
   await Expert.create([{user:account.id,serviceTypes:[...new Set(b.serviceTypes)],verification:{documentPolicyVersion:3,status:'draft'},headline:clean(b.headline),bio:clean(b.bio),city:clean(b.city),languages:b.languages.map(clean),registration:clean(b.registration),yearsExp:Number(b.yearsExp),commissionPct}],{session})
   await Availability.updateOne({expert:account.id},{$setOnInsert:{...defaults,expert:account.id}},{upsert:true,session,setDefaultsOnInsert:true})
   return account
 }).catch(error=>{if(!existing&&error.code===11000)return null;throw error})
 if(!user)return taken()
 try {
   await alert(user.id,'expert.application','Expert application started','Your account is set up. Upload the required documents and submit your application.',{},'application-started:'+user.id)
   for(const adminUser of await User.find({role:{$in:['admin','superadmin']},status:'active'})) await alert(adminUser.id,'expert.application','New expert application started',user.name+' has started an application.',{},'application-started:'+user.id+':'+adminUser.id)
 } catch(error) { console.warn('Expert application notification deferred:',error.message) }
 const challenge=challengeFor(user)
 try{
  const delivery=await issueOtp(user)
  res.status(201).json({verificationRequired:true,challenge,email:user.email,...delivery})
 }catch{
  res.status(201).json({verificationRequired:true,challenge,email:user.email,deliveryFailed:true,devBypassAvailable:developmentBypass(),message:'Your details are saved, but the verification email could not be sent. Use Resend code to try again.'})
 }
})
router.get('/me/dashboard',...mother,async(req,res)=>{
 const m=await motherFor(req.user),bookings=await Booking.find({mother:req.user.id,status:{$in:['confirmed','requested','proposed','held','in_progress']},$or:[{endAt:{$gt:new Date()}},{endAt:null}]}).populate('service').sort({startAt:1}).limit(30)
 const tasks=await Task.find({mother:req.user.id,$or:[{endAt:{$exists:false}},{endAt:null},{endAt:{$gte:new Date()}}]}).populate('expert','name')
 const checks=await TaskCheck.find({mother:req.user.id,date:istDate()})
 const latestNote=await Note.findOne({mother:req.user.id,status:'published'}).sort({publishedAt:-1})
 res.json({profile:m,pregnancy:pregnancy(m),bookings,tasks:tasks.filter(t=>scheduledOn(t,istDate())).map(t=>({...t.toObject(),scheduleLabel:scheduleLabel(t)})),checks,latestNote:latestNote?{...latestNote.toObject(),versions:undefined}:null,coach:m.coach?await User.findById(m.coach).select('name'):null})
})
router.get('/me/care-profile',...mother,async(req,res)=>{
 const m=await motherFor(req.user),full=await Mother.findById(m.id).select('+medicalCipher');await AccessLog.create({actor:req.user.id,mother:req.user.id,resource:'medical'});res.json({...m.toObject(),medical:decrypt(full.medicalCipher,{})})
})
router.put('/me/care-profile',...mother,async(req,res)=>{
 const m=await motherFor(req.user),b=req.body;assert(['ttc','pregnant','postpartum'].includes(b.stage),'Choose your journey stage.')
 if(b.stage==='pregnant')assert(validDate(b.dueDate)||validDate(b.lmpDate),'Enter a due date or last period date.')
 if(b.stage==='postpartum')assert(validDate(b.babyDob)&&b.babyDob<=istDate(),'Enter your baby’s date of birth.')
 assert(b.consents?.terms===true&&b.consents?.privacy===true,'Accept Terms and Privacy to continue.')
 const next={terms:true,privacy:true,shareMedical:b.consents.shareMedical===true,whatsapp:b.consents.whatsapp===true}
 const prior=m.consents?.toObject?.()||m.consents
 if(JSON.stringify(prior)!==JSON.stringify(next))m.consentHistory.push({at:new Date(),before:prior,after:next,version:'2026-10-18'})
 m.consents=next;m.stage=b.stage;m.dueDate=validDate(b.dueDate)?b.dueDate:undefined;m.lmpDate=validDate(b.lmpDate)?b.lmpDate:undefined;m.babyDob=validDate(b.babyDob)?b.babyDob:undefined;m.firstPregnancy=b.firstPregnancy===true
 m.language=clean(b.language).slice(0,80)||'English';m.interests=Array.isArray(b.interests)?b.interests.slice(0,7).map(x=>clean(x).slice(0,80)):[]
 // nosemgrep -- reviewed: keys come from a fixed list
 if(b.medical){const medical={};for(const k of ['obName','hospital','bloodGroup','conditions','allergies','emergencyContact'])medical[k]=String(b.medical[k]||'').slice(0,1000);m.medicalCipher=encrypt(medical)}
 if(!m.coach){const coach=await findCoach();m.coach=coach?.user}
 await m.save();req.user.profile={...req.user.profile.toObject(),stage:b.stage==='pregnant'?'Pregnant':b.stage==='postpartum'?'Postpartum':'Planning pregnancy',dueDate:b.dueDate||'',services:m.interests,language:m.language,completed:true};await req.user.save()
 if(m.coach)await Thread.updateOne({mother:req.user.id,expert:m.coach},{$max:{closesAt:new Date(Date.now()+365*DAY)}},{upsert:true})
 res.json({profile:m,user:{...safeUser(req.user),bookingProfileComplete:true}})
})
router.get('/me/export',...mother,accountLimit('export'),async(req,res)=>{
 securityEvent(req,'data.export',{actor:req.user})
 const m=await motherFor(req.user),full=await Mother.findById(m.id).select('+medicalCipher');res.json({user:safeUser(req.user),profile:{...m.toObject(),medical:decrypt(full.medicalCipher,{})},bookings:await Booking.find({mother:req.user.id}),journal:(await Journal.find({mother:req.user.id}).select('+noteCipher')).map(j=>({...j.toObject(),note:decrypt(j.noteCipher,''),noteCipher:undefined})),notes:await notesFor(req.user,req.user.id),messages:await (async()=>{const threads=await Thread.find({mother:req.user.id}).distinct('_id');return (await Message.find({thread:{$in:threads}}).select('+bodyCipher')).map(x=>({...x.toObject(),body:decrypt(x.bodyCipher,''),bodyCipher:undefined}))})(),notifications:await Notification.find({user:req.user.id}).select('-payload'),reviews:await Review.find({mother:req.user.id}),documents:await Document.find({owner:req.user.id}).select('name mime size createdAt')})
})
router.post('/me/delete-account',...mother,async(req,res)=>{const m=await motherFor(req.user);assert(req.body.confirm==='DELETE','Type DELETE to schedule deletion.');m.deletionAt=new Date(Date.now()+30*DAY);await m.save();await alert(req.user.id,'account.deletion','Deletion requested','Your account will be erased after 30 days. You can cancel this request in Profile.');res.json({deletionAt:m.deletionAt})})
router.post('/me/cancel-deletion',...mother,async(req,res)=>{await Mother.updateOne({user:req.user.id},{$unset:{deletionAt:1}});res.json({ok:true})})
router.get('/me/notifications',...auth,async(req,res)=>list(res,Notification,{user:req.user.id},req))
router.patch('/me/notifications/:id',...auth,async(req,res)=>{const r=await Notification.updateOne({_id:id(req.params.id),user:req.user.id},{$set:{readAt:new Date()}});assert(r.matchedCount,'Notification not found.',404);res.json({ok:true})})
const OPEN=['held','confirmed','in_progress'],ASKING=['requested','proposed']
// Which sessions each dashboard tab shows. A session whose end time has passed is history, whatever its status.
function bookingView(view){
 const now=new Date(),stale=new Date(Date.now()-DAY)
 const ahead={$or:[{endAt:{$gt:now}},{endAt:null,preferredDate:{$gt:stale}}]},behind={$or:[{endAt:{$ne:null,$lte:now}},{endAt:null,preferredDate:{$lte:stale}}]}
 if(view==='upcoming')return {filter:{$and:[{status:{$in:OPEN}},ahead]},sort:{startAt:1,createdAt:-1}}
 if(view==='requests')return {filter:{status:{$in:ASKING}},sort:{createdAt:-1}}
 if(view==='past')return {filter:{$or:[{status:{$nin:[...OPEN,...ASKING]}},{$and:[{status:{$in:OPEN}},behind]}]},sort:{startAt:-1,createdAt:-1}}
 if(view==='unfinished')return {filter:{status:{$in:['confirmed','in_progress']},endAt:{$ne:null,$lte:now}},sort:{endAt:1}}
 if(view==='today'){const start=new Date(istDate()+'T00:00:00+05:30');return {filter:{status:{$in:['confirmed','in_progress','completed']},startAt:{$gte:start,$lt:new Date(+start+DAY)}},sort:{startAt:1}}}
 return {filter:{},sort:{createdAt:-1}}
}
router.get('/care/bookings',...auth,async(req,res)=>{
 assert(isMother(req.user)||req.user.role==='expert'||isAdmin(req.user),'This role cannot access bookings.',403)
 const filter=isMother(req.user)?{$or:[{mother:req.user.id},{user:req.user.id}]}:req.user.role==='expert'?{expert:req.user.id}:{}
 if(req.query.status)filter.status=String(req.query.status)
 const readOnly=isReadOnlyExpert(req.user),view=bookingView(req.query.view),query={...filter,$and:[view.filter]}
 const p=page(req),q=Booking.find(query).populate([{path:'service'},{path:'mother',select:'name'},{path:'expert',select:'name'}]).select(readOnly?'name mother service startAt endAt preferredDate status createdBy request.date request.window request.expiresAt payment.kind payment.amount payment.status payment.captured':'-request.noteCipher +intakeCipher').sort(view.sort).skip((p.page-1)*p.limit).limit(p.limit)
 const items=await q
 const done=items.filter(b=>b.status==='completed').map(b=>b._id)
 const reviewed=new Set(done.length&&isMother(req.user)?(await Review.distinct('booking',{booking:{$in:done}})).map(String):[])
 const notes=new Map(done.length&&!isAdmin(req.user)?(await Note.find({booking:{$in:done},...(isMother(req.user)?{status:'published'}:{expert:req.user.id})}).select('booking status')).map(n=>[String(n.booking),n.status]):[])
 let summary
 if(req.query.summary){const count=name=>Booking.countDocuments({...filter,$and:[bookingView(name).filter]});const [today,requests,unfinished]=await Promise.all([count('today'),count('requests'),count('unfinished')]);summary={today,requests,unfinished}}
 res.json({items:items.map(b=>{const value=b.toObject();if(readOnly)return value;value.reason=b.intakeCipher&&!isAdmin(req.user)?decrypt(b.intakeCipher,''):'';delete value.intakeCipher;if(isAdmin(req.user)&&value.meeting)delete value.meeting.url;value.reviewed=reviewed.has(b.id);value.noteStatus=notes.get(b.id)||null;return value}),...p,total:await Booking.countDocuments(query),...(summary?{summary}:{})})
})
router.post('/bookings',...mother,accountLimit('booking-create'),async(req,res)=>{const booking=await createBooking(req.user,req.body);res.status(201).json({booking,keyId:process.env.RAZORPAY_KEY_ID,mock:paymentMock()})})
router.post('/bookings/:id/mock-payment',...auth,async(req,res)=>{assert(isMother(req.user)||isAdmin(req.user),'Payment access denied.',403);const b=await ownBooking(req);res.json({booking:await mockPayment(b)})})
router.post('/bookings/:id/cancel',...auth,requireWritableWorkspace,accountLimit('booking-cancel'),async(req,res)=>{const b=await ownBooking(req);if(!b.mode){assert(isMother(req.user)&&['requested','confirmed'].includes(b.status),'Booking cannot be cancelled.');b.status='cancelled';await b.save();return res.json({booking:b})}assert(isMother(req.user)||req.user.role==='expert','Use the admin refund action.',403);res.json({booking:await cancelBooking(b,req.user.role==='expert'?'expert':'mother',req.body.reason)})})
router.patch('/me/bookings/:id/cancel',...mother,accountLimit('booking-cancel'),async(req,res)=>{const b=await ownBooking(req);if(b.mode)return res.json({booking:await cancelBooking(b,'mother',req.body.reason||'Cancelled by mother')});assert(b.status==='requested'||b.status==='confirmed','Booking cannot be cancelled.');b.status='cancelled';await b.save();res.json({booking:b})})
router.post('/bookings/:id/reschedule',...mother,async(req,res)=>{
 const b=await ownBooking(req);assert(b.status==='confirmed'&&!b.rescheduled&&+b.startAt-Date.now()>=12*HOUR,'One free reschedule is allowed at least 12 hours before start.')
 const service = await Service.findById(b.service)
 assert(service, 'Service unavailable.', 409)
 const busy=await googleBusy(service.expert,bookingDay(req.body.startAt))
 const updated=await transaction(async session=>{
   await lockParticipants(service.expert,b.mother,session)
   const slot = await checkSlot(service, req.body.startAt, session, { ignoreId: b.id, reschedule: true, motherId:b.mother,busy })
   assert(+slot.startAt !== +b.startAt, 'Choose a different time.')
   const meet = hasMeetCalendar(slot.expert)
   try { return await Booking.findOneAndUpdate({
     _id: b.id, status: 'confirmed', expert: b.expert, startAt: b.startAt, rescheduled: { $ne: true },
   // The video room is opened again so that it stays open until the new end time.
   }, { ...retireMeeting(b), $unset: { roomUrl: 1, roomId: 1, ...(meet ? {} : { meeting: 1 }) }, $set: {
     startAt: slot.startAt, endAt: slot.endAt, preferredDate: slot.startAt, dateKey: slot.dateKey, timeSlot: slot.timeSlot,
     reservedMinutes: slot.reservedMinutes, rescheduled: true, ...(meet ? { meeting: newMeeting('rescheduled') } : {}),
   } }, { returnDocument: 'after',session })
   } catch (error) { slotWriteError(error) }
 })
 assert(updated, 'Booking changed.', 409)
 await onConfirmed(updated)
 res.json({ booking: updated })
})
router.post('/bookings/:id/accept',...expert,async(req,res)=>{const b=await ownBooking(req);res.json({booking:await confirmRequest(b,req.body.startAt)})})
router.post('/bookings/:id/propose',...expert,async(req,res)=>{
 const b=await ownBooking(req);assert(b.status==='requested'&&+b.request.expiresAt>Date.now(),'Request is no longer open.',409)
 assert(Array.isArray(req.body.slots)&&req.body.slots.length>=1&&req.body.slots.length<=3&&new Set(req.body.slots.map(s=>+new Date(s))).size===req.body.slots.length,'Propose one to three available slots.')
 const service=await Service.findById(b.service);for(const s of req.body.slots)await checkSlot(service,s)
 // The mother gets a fresh day to answer.
 b.proposals=req.body.slots;b.status='proposed';b.request.expiresAt=new Date(Date.now()+DAY);await b.save();await alert(b.mother,'booking.proposed','New session times proposed','Choose one of the proposed times in Sessions within 24 hours.',{bookingId:b.id});res.json({booking:b})
})
router.post('/bookings/:id/choose',...mother,async(req,res)=>{const b=await ownBooking(req);assert(b.status==='proposed'&&b.proposals.some(x=>+x===+new Date(req.body.startAt)),'Choose one of the proposed slots.');res.json({booking:await confirmRequest(b,req.body.startAt,{chosenByMother:true})})})
router.post('/bookings/:id/decline',...expert,async(req,res)=>{const b=await ownBooking(req);assert(['requested','proposed'].includes(b.status),'Request is no longer open.',409);assert(clean(req.body.reason).length>=3,'A decline reason is required.');b.status='declined';b.cancel={by:'expert',at:new Date(),reason:clean(req.body.reason).slice(0,1000)};b.payment.refundFraction=1;await b.save();await refundBooking(b,1);await both(b,'booking.declined','Session request declined');res.json({booking:b})})
router.post('/bookings/:id/complete-meet', ...expert, async (req, res) => {
  const booking = await completeSession({ _id: id(req.params.id), expert: req.user.id })
  assert(booking, 'A session can be marked complete once its end time has passed.', 409)
  res.json({ booking })
})
router.post('/admin/bookings/:id/complete',...admin,async(req,res)=>{
 assert(clean(req.body.reason).length>=3,'Add a short reason.')
 const booking=await completeSession({_id:id(req.params.id)})
 assert(booking,'Only a confirmed session whose end time has passed can be marked complete.',409)
 await audit(req,'booking.completed_by_admin',booking.id,null,{status:'completed'},req.body.reason)
 res.json({ok:true})
})
router.get('/bookings/:id/join-token',...auth,requireWritableWorkspace,async(req,res)=>res.json(await joinToken(await ownBooking(req),req.user,{audioOnly:req.query.audioOnly==='true'})))
router.get('/expert/profile/booking-readiness',...expert,async(req,res)=>{
 const profile=await Expert.findOne({user:req.user.id}).select('+googleCipher');assert(profile,'Expert profile not found.',404)
 const services=await Service.find({expert:req.user.id})
 const availability=await Availability.findOne({expert:req.user.id})
 res.set('Cache-Control','no-store').json(bookingReadiness(profile,req.user,services,availability,Date.now(),canHoldCalls(profile)))
})
router.get('/expert/profile',...expert,async(req,res)=>{
 const profile=await Expert.findOne({user:req.user.id})
 res.set('Cache-Control','no-store').json({profile,services:await Service.find({expert:req.user.id,archived:{$ne:true}}),completion:profileCompletion(profile)})
})
router.put('/expert/profile',...expert,async(req,res)=>{
 const e=await Expert.findOne({user:req.user.id});assert(e,'Profile not found.',404)
 const b=req.body,approved=e.verification.status==='approved'
 const before=new Set(profileCompletion(e).missing.map(item=>item.key))
 // photoUrl is deliberately not accepted: a photo only counts when uploaded to /expert/profile/photo.
 for(const k of ['headline','bio','city'])if(b[k]!==undefined)e[k]=clean(b[k]).slice(0,k==='bio'?2000:500)
 if(b.languages!==undefined){assert(Array.isArray(b.languages),'Provide your languages as a list.');e.languages=b.languages.slice(0,10).map(clean).filter(Boolean)}
 // Verified details are locked after approval; a legacy profile may still fill a blank one.
 if(b.registration!==undefined&&clean(b.registration)!==(e.registration||'')){assert(!approved||!e.registration,'Contact support to change a verified registration number.',403);e.registration=clean(b.registration).slice(0,120)}
 if(b.yearsExp!==undefined){assert(b.yearsExp===''||wholeYears(b.yearsExp),'Enter whole years of experience.');e.yearsExp=b.yearsExp===''?undefined:Number(b.yearsExp)}
 if(b.serviceTypes!==undefined){
  assert(Array.isArray(b.serviceTypes)&&b.serviceTypes.every(type=>expertServiceTypes.includes(type)),'Select valid services.')
  const next=[...new Set(b.serviceTypes)]
  if(next.join()!==[...e.serviceTypes].join()){assert(!approved||!e.serviceTypes.length,'Contact support to change your verified services.',403);e.serviceTypes=next}
 }
 if(approved){
  const removed=profileCompletion(e).missing.filter(item=>!before.has(item.key))
  if(removed.length)throw incompleteProfileError({missing:removed},'These are required on your public profile')
 }
 if(b.accepting!==undefined){
  assert(approved&&!credentialBlock(e),'Verification and valid credentials are required.')
  if(b.accepting===true)assertCompleteProfile(e,'Complete your profile before accepting bookings')
  e.accepting=b.accepting===true
 }
 if(b.documents)assert(false,'Use the per-document credential submission endpoint.')
 await e.save();res.json({profile:e,completion:profileCompletion(e)})
})
router.post('/expert/services',...expert,async(req,res)=>{
 const e=await Expert.findOne({user:req.user.id});assert(e?.verification?.status==='approved','Only verified experts can do this.',403)
 const b=req.body;assert(services.includes(b.type)&&(!e.serviceTypes?.length||e.serviceTypes.includes(b.type)),'You can offer only the services you were verified for.',403);assert(clean(b.title)&&Number.isInteger(Number(b.durationMin))&&b.durationMin>=15&&b.durationMin<=120&&b.priceInr>=500&&b.priceInr<=3000,'Service must have a title, duration 15–120 min and price ₹500–₹3,000.')
 const fields={type:b.type,title:clean(b.title),durationMin:Number(b.durationMin),priceInr:Number(b.priceInr),active:b.active!==false}
 const s=b.id?await Service.findOneAndUpdate({_id:id(b.id),expert:req.user.id},{$set:fields},{returnDocument: 'after',runValidators:true}):await Service.create({expert:req.user.id,...fields});assert(s,'Service not found.',404);res.json({service:s})
})
// A service that was ever booked is kept (hidden) so past sessions still show what they were.
router.delete('/expert/services/:id',...expert,async(req,res)=>{
 const s=await Service.findOne({_id:id(req.params.id),expert:req.user.id,archived:{$ne:true}});assert(s,'Service not found.',404)
 if(await Booking.exists({service:s._id})){s.active=false;s.archived=true;await s.save()}else await s.deleteOne()
 res.json({removed:true})
})
router.get('/expert/availability',...expertRead,async(req,res)=>{
 if(!isReadOnlyExpert(req.user))return res.json(await availabilityFor(req.user.id))
 const expertId=req.user.id
 const saved=await Availability.findOne({expert:expertId})
 if(saved)return res.json(saved)
 const defaults=(await Settings.findOne({key:'bookingDefaults'}))?.value||{}
 return res.json(new Availability({...defaults,expert:expertId}))
})
router.put('/expert/availability',...expert,async(req,res)=>{
 const b=req.body;assert(Array.isArray(b.weekly)&&b.weekly.length<=21&&Array.isArray(b.overrides||[]),'Provide weekly availability and overrides.')
 const time=x=>/^([01]\d|2[0-3]):[0-5]\d$/.test(x)
 for(const block of [...b.weekly,...(b.overrides||[])]){assert(block.closed||time(block.start)&&time(block.end)&&block.start<block.end,'Invalid availability hours.');assert(block.date?validDate(block.date):Number.isInteger(block.dow)&&block.dow>=0&&block.dow<=6,'Invalid day.')}
 for(const [key,min,max] of [['bufferMin',0,120],['minNoticeH',0,168],['windowDays',1,90],['maxPerDay',1,24]])assert(Number.isInteger(Number(b[key]))&&b[key]>=min&&b[key]<=max,`Invalid ${key}.`)
 const value={weekly:b.weekly,overrides:b.overrides||[],bufferMin:Number(b.bufferMin),minNoticeH:Number(b.minNoticeH),windowDays:Number(b.windowDays),maxPerDay:Number(b.maxPerDay),allowInstant:b.allowInstant===true,allowRequests:b.allowRequests===true}
 res.json(await Availability.findOneAndUpdate({expert:req.user.id},{$set:value},{upsert:true,returnDocument: 'after',runValidators:true}))
})
router.get('/expert/clients',...expertRead,async(req,res)=>{
 const ids=await Booking.find({expert:req.user.id,status:{$in:['confirmed','in_progress','completed']}}).distinct('mother');res.json({items:await User.find({_id:{$in:ids}}).select(isReadOnlyExpert(req.user)?'name':'name email')})
})
router.get('/clients/:id/notes',...auth,requireWritableWorkspace,async(req,res)=>{assert(isMother(req.user)||req.user.role==='expert','Notes are private.',403);if(isMother(req.user))assert(req.user.id===req.params.id,'Notes are private.',403);res.json({items:await notesFor(req.user,id(req.params.id))})})
router.post('/bookings/:id/note',...expert,async(req,res)=>{
 const b=await ownBooking(req);assert(b.status==='completed','Notes can be published after the session is completed.')
 await expertClient(req,String(b.mother))
 const existing=await Note.findOne({booking:b.id}).select('+privateCipher')
 if(existing?.publishedAt)assert(Date.now()-+existing.publishedAt<DAY,'Published notes can be edited only within 24 hours.',403)
 const input=req.body;assert(clean(input.summary).length>=3&&['draft','published'].includes(input.status),'Enter a summary and valid note status.')
 assert(!(existing?.publishedAt&&input.status==='draft'),'This note is already with the mother. Publish your changes instead; saving it as a draft would hide it.',409)
 const data={expert:req.user.id,mother:b.mother,summary:clean(input.summary).slice(0,10000),recommendations:(input.recommendations||[]).slice(0,50).map(x=>clean(x).slice(0,1000)),privateCipher:encrypt(clean(input.privateNotes).slice(0,10000)),medicalFlag:input.medicalFlag===true,status:input.status}
 if(existing){existing.versions.push({at:new Date(),summary:existing.summary,recommendations:existing.recommendations,privateCipher:existing.privateCipher});Object.assign(existing,data);if(input.status==='published'&&!existing.publishedAt)existing.publishedAt=new Date();await existing.save()}
 else await Note.create({booking:b.id,...data,publishedAt:input.status==='published'?new Date():undefined})
 if(input.status==='published')await alert(b.mother,'note.published','Your session note is ready','Open Sessions to read the summary and recommendations.')
 res.json({ok:true})
})
router.delete('/tasks/:id',...expert,async(req,res)=>{const t=await Task.findOneAndDelete({_id:id(req.params.id),expert:req.user.id});assert(t,'You can remove only your own tasks.',403);res.json({ok:true})})
router.get('/me/journal',...mother,async(req,res)=>{const {page:p,limit}=page(req);const entries=await Journal.find({mother:req.user.id}).select('+noteCipher').sort({date:-1}).skip((p-1)*limit).limit(limit);await AccessLog.create({actor:req.user.id,mother:req.user.id,resource:'journal'});res.json({items:entries.map(j=>({...j.toObject(),note:decrypt(j.noteCipher,''),noteCipher:undefined})),page:p,limit,total:await Journal.countDocuments({mother:req.user.id})})})
router.post('/me/journal',...mother,async(req,res)=>{
 await loadCarePolicy()
 assert(Number.isInteger(req.body.mood)&&req.body.mood>=1&&req.body.mood<=5,'Choose a mood from 1 to 5.');const symptoms=Array.isArray(req.body.symptoms)?req.body.symptoms.slice(0,25).map(x=>clean(x).slice(0,80)):[]
 const m=await motherFor(req.user),red=symptoms.filter(x=>redFlags.includes(x)).sort(),redFlag=red.length>0,date=istDate()
 const previous=await Journal.findOne({mother:req.user.id,date}).select('symptoms followedUpBy followedUpAt')
 const added=red.some(x=>!previous?.symptoms.includes(x)),reopen=redFlag&&(added||previous?.followedUpBy?.length>0)
 const entry=await Journal.findOneAndUpdate({mother:req.user.id,date},{$set:{mood:req.body.mood,symptoms,noteCipher:encrypt(clean(req.body.note).slice(0,5000)),shared:req.body.shared===undefined?m.consents.shareMedical:req.body.shared===true,redFlag},...(reopen?{$unset:{followedUpBy:1,...(added?{acknowledgedAt:1}:{})}}:{})},{upsert:true,returnDocument: 'after',runValidators:true})
 if(redFlag){
  // A new symptom, or a check-in after someone already followed up, alerts again; saving the same entry twice does not.
  const key=`redflag:${entry.id}:${red.join('|')}:${+(previous?.followedUpAt||0)}`,info={motherId:req.user.id,private:true}
  await alert(m.coach,'journal.redflag','Urgent symptom check-in',`${req.user.name} has logged a symptom that needs clinical contact.`,info,key+':coach')
  for(const a of await User.find({role:{$in:['admin','superadmin']}}))await alert(a.id,'journal.redflag','Urgent care follow-up required',`${req.user.name} has logged a symptom that needs clinical contact. ${m.coach?'Make sure her coach follows up.':'No coach is assigned to her yet, so contact her directly.'} Health details stay restricted.`,info,key+':'+a.id)
 }
 res.json({entry:{...entry.toObject(),noteCipher:undefined},redFlag})
})
router.post('/me/journal/:id/acknowledge',...mother,async(req,res)=>{await Journal.updateOne({_id:id(req.params.id),mother:req.user.id},{$set:{acknowledgedAt:new Date()}});res.json({ok:true})})
router.get('/threads',...auth,async(req,res)=>{assert(isMother(req.user)||req.user.role==='expert','Chat is private.',403);res.json({items:await Thread.find(isMother(req.user)?{mother:req.user.id}:{expert:req.user.id}).populate('mother expert','name')})})
async function ownThread(req){const t=await Thread.findById(id(req.params.id));assert(t&&(String(t.mother)===req.user.id||String(t.expert)===req.user.id),'Thread not found.',404);return t}
router.get('/threads/:id/messages',...auth,async(req,res)=>{const t=await ownThread(req),p=page(req),messages=await Message.find({thread:t.id}).select('+bodyCipher').sort({createdAt:-1}).skip((p.page-1)*p.limit).limit(p.limit);if(!isReadOnlyExpert(req.user))await Message.updateMany({thread:t.id,sender:{$ne:req.user.id},readAt:null},{$set:{readAt:new Date()}});res.json({items:messages.reverse().map(m=>({...m.toObject(),body:decrypt(m.bodyCipher,''),bodyCipher:undefined})),...p,total:await Message.countDocuments({thread:t.id}),readOnly:isReadOnlyExpert(req.user)||+t.closesAt<Date.now()})})
router.post('/threads/:id/messages',...auth,requireWritableWorkspace,accountLimit('message'),async(req,res)=>{
 const t=await ownThread(req);assert(+t.closesAt>=Date.now(),'This thread is read-only 30 days after your last session.',403)
 const text=clean(req.body.body);assert(text.length>0&&text.length<=5000,'Message must be 1–5,000 characters.')
 const attachments=(req.body.attachments||[]).slice(0,5);for(const a of attachments)assert(await Document.exists({_id:id(a.documentId),owner:req.user.id}),'Attachment ownership mismatch.')
 const msg=await Message.create({thread:t.id,sender:req.user.id,bodyCipher:encrypt(text),attachments:attachments.map(a=>({documentId:a.documentId,name:clean(a.name)}))})
 const recipient=String(t.mother)===req.user.id?t.expert:t.mother
 emitUser(recipient,'message:new',{thread:t.id,id:msg.id})
 await (await import('./models.js')).Job.updateOne({key:'chat:'+msg.id},{$setOnInsert:{type:'chat',payload:{messageId:msg.id,recipient},dueAt:new Date(Date.now()+2*MIN)}},{upsert:true})
 const crisis=/\b(self[- ]?harm|suicid\w*|kill (myself|me)|end (my|this) life|want to die|don'?t want to (live|be here)|hurt myself|no reason to live|better off dead)\b/i.test(text)
 if(crisis){
  await Message.updateOne({_id:msg.id},{$set:{reported:true,safetyFlag:true}})
  const clinicians=await Expert.find({safetyOnCall:true,'verification.status':'approved'}).distinct('user')
  const staff=await User.find({$or:[{role:{$in:['admin','superadmin']}},{_id:{$in:clinicians},status:'active'},{role:'staff',status:'active',adminPermissions:{$in:['moderation.read','moderation.manage']}}]})
  const people=await User.find({_id:{$in:[t.mother,t.expert]}}).select('name'),nameOf=uid=>people.find(p=>p.id===String(uid))?.name
  for(const u of staff)await alert(u.id,'chat.safety','Urgent message safety review',`Chat between ${nameOf(t.mother)||'a mother'} and ${nameOf(t.expert)||'her expert'}: a message was flagged and needs a safety check now.`,{messageId:msg.id,threadId:t.id,private:true},`safety:${msg.id}:${u.id}`)
 }
 res.status(201).json({id:msg.id,...(crisis?{safetyNotice:'If you are in danger or thinking of harming yourself, please call your local emergency number or Tele-MANAS at 14416 (India, free, 24x7) right now. Your care team has been alerted.'}:{})})
})
router.post('/messages/:id/report',...auth,requireWritableWorkspace,accountLimit('report'),accountLimit('report-hour'),async(req,res)=>{const msg=await Message.findById(id(req.params.id));assert(msg,'Message not found.',404);const t=await Thread.findById(msg.thread);assert(t&&[String(t.mother),String(t.expert)].includes(req.user.id),'Access denied.',403);msg.reported=true;await msg.save();res.json({ok:true})})
router.get('/me/membership',...mother,async(req,res)=>res.json({profile:await motherFor(req.user),plans,subscription:await Subscription.findOne({mother:req.user.id}).sort({createdAt:-1})}))
router.post('/subscriptions',...mother,async(req,res)=>{await motherFor(req.user);res.json(await createSubscription(req.user,req.body.plan))})
router.post('/subscriptions/change',...mother,async(req,res)=>{
 const next=req.body.plan;assert(Object.hasOwn(plans,next),'Unknown plan.');const sub=await Subscription.findOne({mother:req.user.id,status:'active'});assert(sub,'No active subscription.',404);assert(next!==sub.plan,'This is already your plan.')
 const upgrade=plans[next].price>plans[sub.plan].price
 if(paymentMock()&&sub.providerId.startsWith('mock_')){
   if(upgrade){await Mother.updateOne({user:req.user.id},{$set:{plan:next},$inc:{credits:Math.max(0,plans[next].credits-plans[sub.plan].credits)}});sub.plan=next}else sub.pendingPlan=next
 }else if(next==='sanctuary'){await razor(`/subscriptions/${sub.providerId}/cancel`,{cancel_at_cycle_end:1});sub.pendingPlan=next}
 else{const planId=process.env[next==='village'?'RAZORPAY_VILLAGE_PLAN_ID':'RAZORPAY_PREMIUM_PLAN_ID'];assert(planId,'Configure subscription plan IDs.',503);await razor(`/subscriptions/${sub.providerId}`,{plan_id:planId,schedule_change_at:upgrade?'now':'cycle_end',customer_notify:1},'PATCH');sub.pendingPlan=next}
 await sub.save();res.json({subscription:sub,message:upgrade?'Upgrade submitted; credits are activated after verified payment.':'Downgrade scheduled for the next renewal.'})
})
router.get('/expert/earnings',...expertRead,async(req,res)=>{
 const e=await Expert.findOne({user:req.user.id}),bookings=await Booking.find({expert:req.user.id,status:'completed'}).sort({endAt:-1}),items=bookings.map(b=>({booking:b.id,date:b.endAt,...payoutFor(b,e.commissionPct),payableAfter:new Date(+b.endAt+48*HOUR),paid:!!b.payoutId}));const hosted=await Group.find({host:req.user.id,startAt:{$lt:new Date()}});for(const g of hosted){const end=new Date(+g.startAt+g.durationMin*MIN);if(+end>Date.now())continue;for(const reg of await GroupRegistration.find({group:g.id,status:'confirmed',amount:{$gt:0}})){const fee=Math.round(reg.amount*30)/100;items.push({booking:reg.id,date:end,gross:reg.amount,fee,net:Math.round((reg.amount-fee)*100)/100,payableAfter:new Date(+end+48*HOUR),paid:!!reg.payoutId,group:g.title})}}res.json({items,gross:items.reduce((s,x)=>s+x.gross,0),fee:items.reduce((s,x)=>s+x.fee,0),net:items.reduce((s,x)=>s+x.net,0),payouts:await Payout.find({expert:req.user.id}).sort({createdAt:-1})})
})
router.post('/bookings/:id/review',...mother,accountLimit('review'),async(req,res)=>{
 const b=await ownBooking(req);assert(b.status==='completed'&&Date.now()-+b.endAt<=14*DAY,'Reviews are available for 14 days after a completed session.');assert(Number.isInteger(req.body.stars)&&req.body.stars>=1&&req.body.stars<=5,'Choose 1–5 stars.');await Review.create({booking:b.id,mother:req.user.id,expert:b.expert,stars:req.body.stars,text:clean(req.body.text).slice(0,2000)});await recalculateRating(b.expert);res.json({ok:true})
})
router.get('/expert/reviews',...expertRead,async(req,res)=>list(res,Review,{expert:req.user.id},req,{path:'mother',select:'name'},isReadOnlyExpert(req.user)?'stars text mother reply':undefined))
router.post('/reviews/:id/reply',...expert,async(req,res)=>{assert(clean(req.body.text),'Enter a reply.');const r=await Review.findOneAndUpdate({_id:id(req.params.id),expert:req.user.id,reply:{$in:[null,'']}},{$set:{reply:clean(req.body.text).slice(0,2000)}},{returnDocument: 'after'});assert(r,'Review already replied to or not found.',409);res.json({review:r})})
router.post('/reviews/:id/report',...auth,requireWritableWorkspace,accountLimit('report'),accountLimit('report-hour'),async(req,res)=>{assert(clean(req.body.reason),'Give a report reason.');const r=await Review.updateOne({_id:id(req.params.id),$or:[{expert:req.user.id},{mother:req.user.id}]},{$set:{reportReason:clean(req.body.reason).slice(0,500)}});assert(r.matchedCount,'Review not found.',404);res.json({ok:true})})
router.get('/groups',async(req,res)=>res.json({items:await Group.find({status:'live',startAt:{$gt:new Date()},host:{$in:await activeExpertIds()}}).select('-registrations').populate('host','name')}))
router.get('/expert/groups',...expertRead,async(req,res)=>{
 if(!isReadOnlyExpert(req.user))return list(res,Group,{host:req.user.id},req)
 return list(res,Group,{host:req.user.id},req,null,'title startAt status capacity registrations',
   group=>({_id:group.id,title:group.title,startAt:group.startAt,status:group.status,capacity:group.capacity,registeredCount:group.registrations?.length||0}))
})
router.post('/expert/groups',...expert,async(req,res)=>{assert(clean(req.body.title)&&+new Date(req.body.startAt)>Date.now()&&Number.isInteger(req.body.capacity)&&req.body.capacity>=1&&req.body.capacity<=500&&Number.isInteger(req.body.durationMin)&&req.body.durationMin>=15&&req.body.durationMin<=180&&Number.isInteger(req.body.priceInr)&&req.body.priceInr>=0&&req.body.priceInr<=100000,'Enter valid group session details: whole numbers, price ₹0–₹1,00,000.');const g=await Group.create({host:req.user.id,title:clean(req.body.title),startAt:req.body.startAt,durationMin:req.body.durationMin,capacity:req.body.capacity,priceInr:req.body.priceInr,audience:clean(req.body.audience)});res.status(201).json({group:g})})
router.get('/me/library',...mother,async(req,res)=>{const m=await motherFor(req.user);res.json({bookmarks:m.bookmarks,groups:m.groups,sessions:await Group.find({'registrations.mother':req.user.id}).select('-registrations').populate('host','name')})})
router.put('/me/library',...mother,async(req,res)=>{const m=await motherFor(req.user);if(Array.isArray(req.body.bookmarks))m.bookmarks=req.body.bookmarks.slice(0,100).map(x=>clean(x).slice(0,500));if(Array.isArray(req.body.groups))m.groups=req.body.groups.slice(0,30).map(x=>clean(x).slice(0,80));await m.save();res.json({profile:m})})
router.get('/care/templates',...expert,async(req,res)=>res.json({items:await CareTemplate.find()}))
// Administrator routes expose operational metadata, never medical summaries or journals.
router.get('/admin/care/experts',...admin,async(req,res)=>{
 const tabs={pending:['pending'],approved:['approved'],changes:['more_info','rejected']}
 const filter=tabs[req.query.group]?{'verification.status':{$in:tabs[req.query.group]}}:req.query.includeDrafts==='true'?{}:{'verification.status':{$ne:'draft'}}
 const p=page(req),rows=await Expert.find(filter).sort({createdAt:-1}).skip((p.page-1)*p.limit).limit(p.limit).populate([{path:'user',select:'name email status'},{path:'verification.reviewedBy',select:'name email'}])
 const counts=Object.fromEntries(await Promise.all(Object.entries(tabs).map(async([key,states])=>[key,await Expert.countDocuments({'verification.status':{$in:states}})])))
 res.json({items:rows.map(profile=>({...profile.toObject(),completion:profileCompletion(profile)})),...p,total:await Expert.countDocuments(filter),counts})
})
router.patch('/admin/experts/:id/verification',...admin,async(req,res)=>{
 const e=await Expert.findById(id(req.params.id));assert(e,'Expert not found.',404)
 const b=req.body,before=e.verification.toObject()
 assert(['approved','rejected','more_info','pending'].includes(b.status),'Choose an application verdict.')
 if(b.status==='pending')assert(!['draft','pending'].includes(e.verification.status)&&clean(b.reason).length>=3,'Reopening a reviewed application requires a completed verdict and a reason.')
 const legacyChecks=Array.isArray(b.checks)&&[1,5].includes(b.checks.length)&&b.checks.every(v=>typeof v==='boolean')
 const attested=b.reviewAttested===true||(Array.isArray(b.checks)&&b.checks.length===5&&b.checks.every(Boolean))
 if(b.status!=='pending')assert(attested,'Confirm that you reviewed all documents and verified the expert details before submitting a verdict.')
 if(b.status==='approved'){
  assert(e.verification.status!=='draft','The expert must submit the completed application first.')
  assertCompleteProfile(e,'This profile cannot be verified until the expert adds')
  assert(attested,'Confirm that you reviewed all documents and verified the expert details before marking the profile Verified.')
  if([2,3].includes(e.verification.documentPolicyVersion)){
   const checklist=applicationChecklist(e)
   assert(checklist.every(x=>x.ready),'A required document is missing, rejected, or expired. Ask the expert to correct it before verifying.')
   const documents=e.verification.documents||[]
   for(const spec of applicationDocumentSpecs(e)){
    const latest=documents.filter(doc=>matchesApplicationDocument(doc,spec)).at(-1)
    assert(latest,'A required credential is missing: '+spec.label+'.')
    latest.status='verified';latest.reviewReason='Verified during the administrator’s application review.';latest.verifiedBy=req.user.id;latest.verifiedAt=new Date()
   }
   e.markModified('verification.documents')
  }
  assert(!credentialBlock({...e.toObject(),verification:{...e.verification.toObject(),expiresAt:undefined}}),'A required credential is missing or expired.')
 }
 if(['rejected','more_info'].includes(b.status))assert(clean(b.reason).length>=3,'Add a reason so the expert knows what to do next.')
 const checks=legacyChecks?b.checks:(e.verification.checks||[false])
 const reviewedAt=new Date(),reason=clean(b.reason),reviewHistory=[...(e.verification.reviewHistory||[]),{status:b.status,reason,reviewedBy:req.user.id,reviewedAt,reviewAttested:attested,documentStatuses:(e.verification.documents||[]).map(doc=>({kind:doc.kind,status:doc.status,documentId:doc.documentId}))}].slice(-50)
 e.verification={...e.verification.toObject(),status:b.status,autoPaused:false,checks,reviewAttested:attested,reviewedBy:req.user.id,reviewedAt,reason,reviewHistory,expiresAt:b.expiresAt||undefined,...(b.introCallDone===true?{introCallAt:e.verification.introCallAt||reviewedAt}:{})}
 e.accepting=false
 if(req.user.role==='superadmin'&&b.commissionPct!==undefined){assert([15,20].includes(Number(b.commissionPct)),'Commission must be 15 or 20%.');e.commissionPct=Number(b.commissionPct)}
 if(req.user.role==='superadmin')e.isCoach=b.isCoach===true
 await transaction(async session=>{
   const account=await User.findById(e.user).session(session)
   assert(account&&account.status!=='deleted','Expert account is unavailable.',409)
   await Expert.updateOne({_id:e.id,updatedAt:e.updatedAt},{$set:{verification:e.toObject().verification,accepting:false,commissionPct:e.commissionPct,isCoach:e.isCoach}},{session}).then(result=>assert(result.matchedCount,'Application changed. Refresh and retry.',409))
   if(account.status!=='suspended') {
     await User.updateOne({_id:account.id,status:account.status},{$set:{status:b.status==='approved'?'active':'pending',...(b.status==='approved'?{emailVerified:true,verificationMethod:'admin'}:{})}},{session})
   }
 })
 await audit(req,'expert.verification',e.id,before,{status:b.status,reviewAttested:attested,documentCount:e.verification.documents?.length||0},b.reason)
 await alert(e.user,'expert.verification','Expert application updated',b.status==='approved'?'Your profile is verified. Complete your profile, services, and availability to start accepting bookings.':clean(b.reason)||'Your application is under review.')
 let affected=[]
 if(b.status!=='approved'){
  affected=await upcomingFor(e.user)
  if(b.status==='rejected'&&affected.length)await notifySessions(affected,(await User.findById(e.user))?.name,false)
 }
 res.json({profile:e,affected:affected.map(sessionSummary)})
})
router.patch('/admin/experts/:id/settings',...admin,async(req,res)=>{
 const e=await Expert.findById(id(req.params.id));assert(e,'Expert not found.',404)
 const b=req.body,set={}
 if(b.commissionPct!==undefined||b.isCoach!==undefined)assert(req.user.role==='superadmin','Only a superadmin can change commission or coach status.',403)
 if(b.commissionPct!==undefined){assert([15,20].includes(Number(b.commissionPct)),'Commission must be 15 or 20%.');set.commissionPct=Number(b.commissionPct)}
 if(b.isCoach!==undefined)set.isCoach=b.isCoach===true
 if(b.safetyOnCall!==undefined){assert(b.safetyOnCall!==true||e.verification.status==='approved','Only verified experts can be on call for safety alerts.');set.safetyOnCall=b.safetyOnCall===true}
 if(b.introCallDone!==undefined)set['verification.introCallAt']=b.introCallDone===true?e.verification.introCallAt||new Date():null
 assert(Object.keys(set).length,'Nothing to change.')
 const before={commissionPct:e.commissionPct,isCoach:e.isCoach,safetyOnCall:e.safetyOnCall,introCallAt:e.verification.introCallAt}
 await Expert.updateOne({_id:e.id},{$set:set});await audit(req,'expert.settings',e.id,before,set,clean(b.reason)||'Account settings updated')
 res.json({ok:true})
})
router.get('/admin/care/bookings',...admin,async(req,res)=>{
 const active=await activeExpertIds(),activeSet=new Set(active.map(String)),live=[...OPEN,...ASKING]
 const unavailable={status:{$in:live},expert:{$exists:true,$nin:active},$or:[{endAt:{$gt:new Date()}},{endAt:null}]}
 const show=req.query.show==='unavailable'?{filter:unavailable,sort:{startAt:1}}:req.query.show==='unfinished'?bookingView('unfinished'):{filter:{},sort:{createdAt:-1}}
 const p=page(req),filter={...(req.query.status?{status:String(req.query.status)}:{}),$and:[show.filter]},items=await Booking.find(filter).populate([{path:'mother',select:'name email'},{path:'expert',select:'name'},{path:'service',select:'title'}]).select('-request.noteCipher -notes +intakeCipher').sort(show.sort).skip((p.page-1)*p.limit).limit(p.limit)
 res.json({items:items.map(b=>{const value=b.toObject();delete value.intakeCipher;if(value.meeting)delete value.meeting.url;value.expertUnavailable=Boolean(b.expert)&&live.includes(b.status)&&(!b.endAt||+b.endAt>Date.now())&&!activeSet.has(String(b.expert._id||b.expert));return value}),...p,total:await Booking.countDocuments(filter)})
})
router.post('/admin/bookings',...admin,async(req,res)=>{
 const customer=await User.findOne({_id:id(req.body.customerId),role:{$in:['user','mother']},status:'active'});assert(customer,'Choose an active customer account.',404)
 assert(clean(req.body.adminReason).length>=3,'Provide a reason for creating this booking on the customer’s behalf.')
 assert(req.body.acceptedTerms===true,'Confirm the customer has accepted the booking, cancellation, and privacy terms.')
 assert(req.body.mode==='instant','Admin-created bookings must use an available confirmed slot.')
 const booking=await createBooking(customer,req.body,{createdBy:req.user.id})
 await audit(req,'booking.created_for_customer',booking.id,null,{customer:customer.id,expert:booking.expert,service:booking.service,slot:booking.startAt},req.body.adminReason)
 res.status(201).json({booking,keyId:process.env.RAZORPAY_KEY_ID,mock:paymentMock()})
})
router.post('/admin/bookings/:id/cancel',...admin,async(req,res)=>{
 const booking=await Booking.findById(id(req.params.id));assert(booking,'Booking not found.',404)
 assert(booking.mother,'Only individual customer appointments can be cancelled here.',400)
 const before={status:booking.status,payment:booking.payment?.status}
 // Cancelling refunds the whole payment, so it follows the same approval rules as the refund action.
 const refund=booking.payment?.captured&&booking.payment.kind!=='credit'&&!booking.payment.refunded?Number(booking.payment.amount)||0:0
 if(refund>0){
  assert(req.user.role==='superadmin'||refund<=5000,'Cancelling this session would refund more than ₹5,000, which requires a superadmin.',403)
  assertRecentAuth(req)
 }
 const reason=clean(req.body.reason).slice(0,1000)
 const updated=await cancelBooking(booking,'admin',reason)
 await audit(req,'booking.cancelled_by_admin',booking.id,before,{status:updated.status,refundFraction:updated.payment?.refundFraction},reason)
 res.json({booking:updated})
})
router.post('/admin/bookings/:id/refund',...admin,requireRecentAuth,async(req,res)=>{const b=await Booking.findById(id(req.params.id));assert(b,'Booking not found.',404);assert([0.5,1].includes(Number(req.body.fraction))&&clean(req.body.reason).length>=3,'Choose full/50% refund and provide a reason.');const amount=b.payment.amount*Number(req.body.fraction);assert(req.user.role==='superadmin'||amount<=5000,'Refunds above ₹5,000 require superadmin.',403);assert(!b.payment.refunded,'Refund already processed.',409);b.payment.refundFraction=Number(req.body.fraction);b.payment.refundReason=clean(req.body.reason);b.payment.refundState='pending';await b.save();await refundBooking(b,Number(req.body.fraction));await audit(req,'booking.refund',b.id,{captured:b.payment.captured},{fraction:req.body.fraction},req.body.reason);res.json({ok:true})})
router.post('/admin/bookings/:id/reassign',...admin,async(req,res)=>{
 const b=await Booking.findById(id(req.params.id));assert(b&&b.status==='confirmed','Only confirmed bookings can be reassigned.');assert(clean(req.body.reason).length>=3,'Provide a reassignment reason.');const old=await Service.findById(b.service),s=await Service.findOne({_id:id(req.body.serviceId),active:true,type:old.type,durationMin:b.durationMin});assert(s,'Choose a replacement with the same service and duration.')
 assert(String(s.expert) !== String(b.expert), 'Choose a different expert.')
 const busy=await googleBusy(s.expert,bookingDay(b.startAt))
 const expertName = (await User.findById(s.expert)).name
 const updated=await transaction(async session=>{
   await lockParticipants(s.expert,b.mother,session)
   const slot=await checkSlot(s,b.startAt,session,{ignoreId:b.id,reschedule:true,motherId:b.mother,busy})
   const meet = hasMeetCalendar(slot.expert)
   try { return await Booking.findOneAndUpdate({
     _id: b.id, status: 'confirmed', expert: b.expert, startAt: b.startAt,
   }, { ...retireMeeting(b), ...(meet ? {} : { $unset: { meeting: 1 } }), $set: {
     expert: s.expert, expertKey: String(s.expert), expertId: String(s.expert), expertName,
     service: s.id, reservedMinutes: slot.reservedMinutes, ...(meet ? { meeting: newMeeting('reassigned') } : {}),
   } }, { returnDocument: 'after',session })
   } catch (error) { slotWriteError(error) }
 })
 assert(updated, 'Booking changed.', 409)
 await onConfirmed(updated)
 await alert(b.expert, 'booking.released', 'Session reassigned', 'This session has moved to another Garbhika expert.')
 await audit(req,'booking.reassign',b.id,{expert:b.expert},{expert:s.expert},req.body.reason)
 res.json({ok:true})
})
router.get('/admin/care/customers',...admin,async(req,res)=>{
 const filter={role:{$in:['user','mother']},status:'active'},term=clean(req.query.q).slice(0,80)
 if(term){const escaped=term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');filter.$or=[{name:new RegExp(escaped,'i')},{email:new RegExp(escaped,'i')}]}
 const p=page(req),items=await User.find(filter).select('name email role status').sort({name:1}).skip((p.page-1)*p.limit).limit(p.limit)
 res.json({items,...p,total:await User.countDocuments(filter)})
})
router.get('/admin/care/users',...admin,async(req,res)=>{
 const filter={role:{$nin:['admin','superadmin','staff']}},term=clean(req.query.q).slice(0,80)
 if(term){const match=new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'i');filter.$or=[{name:match},{email:match}]}
 await list(res,User,filter,req,null,'name email role status createdAt')
})
// One account, for the Users screen. Operational details only: health records, journals, documents and chats stay out.
router.get('/admin/care/users/:id',...admin,async(req,res)=>{
 const u=await User.findOne({_id:id(req.params.id),role:{$nin:['admin','superadmin','staff']}})
 assert(u,'Account not found.',404)
 // Delegated staff see only the parts their other permissions already allow.
 const may=permission=>req.user.role!=='staff'||hasAdminPermission(req.user.adminPermissions,permission)
 const isExpert=u.role==='expert',day=value=>value?new Date(value).toISOString().slice(0,10):''
 const account={_id:u.id,name:u.name,email:u.email,role:u.role,status:u.status||'active',emailVerified:u.emailVerified===true,twoStep:u.mfaEnabled===true,phone:u.notificationPhone||'',createdAt:u.createdAt,lastLoginAt:u.lastLoginAt||null,termsAcceptedAt:u.termsAcceptedAt||null,marketingOptIn:u.marketingOptIn===true}
 let mother=null,expert=null,sessions=null
 if(!isExpert){
  const m=await Mother.findOne({user:u.id}).populate('coach','name email'),signup=u.profile||{}
  account.phone=m?.notificationPhone||account.phone
  mother={
   profileComplete:signup.completed===true,stage:m?.stage||signup.stage||'',dueDate:day(m?.dueDate)||signup.dueDate||'',babyDob:day(m?.babyDob),firstPregnancy:m?.firstPregnancy??null,
   language:m?.language||signup.language||'',interests:m?.interests?.length?m.interests:signup.services||[],
   coach:m?.coach?{name:m.coach.name,email:m.coach.email}:null,plan:m?.plan||'',credits:m?.credits??0,
   consents:{terms:m?.consents?.terms===true,privacy:m?.consents?.privacy===true,shareMedical:m?.consents?.shareMedical===true,whatsapp:m?.consents?.whatsapp===true},
   deletionAt:m?.deletionAt||null,
  }
  await AccessLog.create({actor:req.user.id,mother:u.id,resource:'admin-account-view'})
 }else if(may('experts.read')){
  const e=await Expert.findOne({user:u.id}).populate('verification.reviewedBy','name')
  if(e){
   const v=e.verification||{},completion=profileCompletion(e)
   expert={
    profileId:e.id,hasPhoto:Boolean(e.photo?.id),headline:e.headline||'',bio:e.bio||'',city:e.city||'',languages:e.languages||[],yearsExp:e.yearsExp??null,registration:e.registration||'',serviceTypes:e.serviceTypes||[],
    verification:{status:v.status||'draft',submittedAt:v.submittedAt||null,reviewedAt:v.reviewedAt||null,reviewedBy:v.reviewedBy?.name||'',introCallAt:v.introCallAt||null,reason:v.reason||''},
    accepting:e.accepting===true,isCoach:e.isCoach===true,safetyOnCall:e.safetyOnCall===true,commissionPct:e.commissionPct,rating:e.rating||0,reviewCount:e.reviewCount||0,
    missing:completion.missing.map(item=>item.label),
    documents:(v.documents||[]).map(d=>({kind:d.kind||'document',name:d.name||'',status:d.status||'pending',expiresOn:d.expiresOn||''})),
    services:(await Service.find({expert:u.id,archived:{$ne:true}})).map(s=>({_id:s.id,title:s.title,type:s.type,durationMin:s.durationMin,priceInr:s.priceInr,active:s.active!==false})),
   }
  }
 }
 if(may('bookings.read')){
  const filter=isExpert?{expert:u.id}:{$or:[{mother:u.id},{user:u.id}]}
  const rows=await Booking.find(filter).sort({startAt:-1,createdAt:-1}).limit(20).populate([{path:'expert',select:'name'},{path:'mother',select:'name'},{path:'service',select:'title'}])
  sessions={total:await Booking.countDocuments(filter),items:rows.map(b=>({_id:b.id,with:isExpert?b.mother?.name||b.name:b.expert?.name||b.expertName||'',title:b.service?.title||'Consultation',startAt:b.startAt||null,date:b.dateKey||'',status:b.status}))}
 }
 res.set('Cache-Control','no-store').json({account,mother,expert,sessions})
})
router.patch('/admin/users/:id/status',...admin,requireRecentAuth,async(req,res)=>{const u=await User.findById(id(req.params.id));assert(u&&u.id!==req.user.id,'Cannot change your own status.');assert(!['admin','superadmin','staff'].includes(u.role)||req.user.role==='superadmin','Only superadmin can manage administrative accounts.',403);assert(['active','suspended'].includes(req.body.status)&&clean(req.body.reason).length>=3,'A status and reason are required.');const before=u.status
 if(req.body.status==='suspended'){if(before!=='suspended')u.statusBeforeSuspension=before;u.status='suspended'}
 else{
  // Reactivating never approves anyone: an expert returns to the state their review allows.
  if(u.role==='expert')u.status=(await Expert.exists({user:u.id,'verification.status':'approved'}))?'active':'pending'
  else u.status=u.statusBeforeSuspension||'active'
  u.statusBeforeSuspension=undefined
 }
 u.tokenVersion++;await u.save();await audit(req,'user.status',u.id,before,u.status,req.body.reason)
 await Refresh.deleteMany({user:u.id});disconnectUser(u.id)
 securityEvent(req,'admin.account_status',{actor:req.user,target:u.id,details:{before,after:u.status}})
 let affected=[]
 if(u.role==='expert'){
  affected=await upcomingFor(u.id)
  if(u.status==='suspended'&&before!=='suspended')await notifySessions(affected,u.name,false)
  else if(before==='suspended'&&u.status==='active')await notifySessions(affected,u.name,true)
 }
 res.json({user:safeUser(u),affected:u.status==='active'?[]:affected.map(sessionSummary)})
})
router.get('/admin/care/payments',...admin,async(req,res)=>list(res,Booking,{'payment.orderId':{$exists:true}},req,[{path:'mother expert',select:'name'}],'-request.noteCipher -notes -meeting.url'))
router.get('/admin/care/inquiries',...admin,async(req,res)=>list(res,Inquiry,{},req))
router.patch('/admin/care/inquiries/:id',...admin,async(req,res)=>{assert(['new','in_progress','resolved'].includes(req.body.status),'Invalid status.');await Inquiry.updateOne({_id:id(req.params.id)},{$set:{status:req.body.status}});await audit(req,'inquiry.status',req.params.id,null,req.body.status,'Status updated');res.json({ok:true})})
router.get('/admin/care/moderation',...admin,async(req,res)=>{
 const reviews=await Review.find({reportReason:{$exists:true,$ne:''}}).populate('mother expert','name')
 const messages=await Message.find({reported:true}).select('_id thread sender createdAt safetyFlag').sort({safetyFlag:-1,createdAt:-1}).limit(100)
 const threads=await Thread.find({_id:{$in:messages.map(m=>m.thread)}}).populate('mother expert','name')
 res.json({reviews,messages:messages.map(m=>{const t=threads.find(x=>x.id===String(m.thread));return {...m.toObject(),motherName:t?.mother?.name,expertName:t?.expert?.name}})})
})
router.get('/admin/reported-messages/:id',...admin,async(req,res)=>{const msg=await Message.findOne({_id:id(req.params.id),reported:true}).select('+bodyCipher');assert(msg,'Reported message not found.',404);await audit(req,'reported_message.read',msg.id,null,null,'Reported content review')
 const t=await Thread.findById(msg.thread),[mother,expert,record]=await Promise.all([User.findById(t?.mother).select('name email notificationPhone'),User.findById(t?.expert).select('name email notificationPhone'),Mother.findOne({user:t?.mother}).select('notificationPhone')])
 const contact=(u,phone)=>u?{name:u.name,email:u.email,phone:phone||u.notificationPhone||''}:null
 res.json({message:{...msg.toObject(),body:decrypt(msg.bodyCipher,''),bodyCipher:undefined},sentBy:String(msg.sender)===String(t?.mother)?'mother':'expert',mother:contact(mother,record?.notificationPhone),expert:contact(expert)})
})
router.patch('/admin/reported-messages/:id',...admin,async(req,res)=>{
 assert(clean(req.body.reason).length>=3,'Add a short note about what was done.')
 const msg=await Message.findOneAndUpdate({_id:id(req.params.id),reported:true},{$set:{reported:false,reportResolvedAt:new Date(),reportResolvedBy:req.user.id}},{returnDocument: 'after'})
 assert(msg,'Reported message not found.',404);await audit(req,'reported_message.resolved',msg.id,null,'resolved',req.body.reason);res.json({ok:true})
})
router.patch('/admin/reviews/:id',...admin,async(req,res)=>{assert(['visible','removed'].includes(req.body.status)&&clean(req.body.reason),'Choose a moderation decision and reason.');const review=await Review.findByIdAndUpdate(id(req.params.id),{$set:{status:req.body.status},$unset:{reportReason:1}},{returnDocument: 'after'});assert(review,'Review not found.',404);await recalculateRating(review.expert);await audit(req,'review.moderate',review.id,null,req.body.status,req.body.reason);await alert(review.mother,'review.moderated','Review moderation update',clean(req.body.reason));res.json({ok:true})})
router.get('/admin/care/settings',...admin,async(req,res)=>{await loadCarePolicy(true);res.json({items:await Settings.find({key:{$ne:'googleFeatures'}}),templates:await CareTemplate.find(),plans,redFlags,google:googleStatus()})})
router.get('/admin/care/groups',...admin,async(req,res)=>list(res,Group,{},req,{path:'host',select:'name'}))
router.patch('/admin/care/groups/:id',...admin,async(req,res)=>{assert(['live','rejected'].includes(req.body.status),'Choose live or rejected.');await transaction(async session=>{const g=await Group.findById(id(req.params.id)).session(session);assert(g,'Group not found.',404);await Expert.updateOne({user:g.host},{$inc:{lockVersion:1}},{session});if(req.body.status==='live'){const end=new Date(+g.startAt+g.durationMin*MIN);assert(!await Booking.exists({expert:g.host,status:{$in:['confirmed','in_progress','held']},startAt:{$lt:end},endAt:{$gt:g.startAt}}).session(session),'Group overlaps an individual booking.',409);assert(!await Group.exists({_id:{$ne:g._id},host:g.host,status:'live',startAt:{$lt:end},$expr:{$gt:[{$add:['$startAt',{$multiply:['$durationMin',MIN]}]},g.startAt]}}).session(session),'Group overlaps another group.',409)}g.status=req.body.status;await g.save({session})});await audit(req,'group.review',req.params.id,null,req.body.status,req.body.reason||'Group review');res.json({ok:true})})
router.get('/admin/care/payouts',...admin,async(req,res)=>list(res,Payout,{},req,{path:'expert',select:'name email'}))
router.post('/admin/payouts/:id/mark-paid',...admin,requireRole('superadmin'),requireRecentAuth,async(req,res)=>{assert(clean(req.body.utr).length>=5&&clean(req.body.utr).length<=60,'Enter the bank transfer UTR (5 to 60 characters).');const p=await Payout.findOneAndUpdate({_id:id(req.params.id),status:'pending'},{$set:{status:'paid',utr:clean(req.body.utr)}},{returnDocument: 'after'});assert(p,'Pending payout not found.',404);await audit(req,'payout.paid',p.id,null,{utr:p.utr},'Bank transfer recorded');await alert(p.expert,'payout.paid','Payout sent','Your earnings statement has been updated.');res.json({payout:p})})
async function auditTargets(rows){
 const ids=[...new Set(rows.map(r=>String(r.resourceId)).filter(x=>/^[a-f0-9]{24}$/i.test(x)))],within={_id:{$in:ids}}
 const [users,experts,bookings,groups,reviews,inquiries]=await Promise.all([
  User.find(within).select('name'),Expert.find(within).select('user').populate('user','name'),Booking.find(within).select('name startAt expert').populate('expert','name'),
  Group.find(within).select('title'),Review.find(within).select('mother expert').populate('mother expert','name'),Inquiry.find(within).select('name'),
 ])
 const labels=new Map()
 for(const u of users)labels.set(u.id,u.name)
 for(const e of experts)labels.set(e.id,'Expert: '+(e.user?.name||'unknown'))
 for(const b of bookings)labels.set(b.id,`Session: ${b.name||'mother'} with ${b.expert?.name||'expert'}${b.startAt?', '+istDate(b.startAt):''}`)
 for(const g of groups)labels.set(g.id,'Group session: '+g.title)
 for(const r of reviews)labels.set(r.id,`Review of ${r.expert?.name||'an expert'} by ${r.mother?.name||'a mother'}`)
 for(const i of inquiries)labels.set(i.id,'Inquiry from '+i.name)
 return labels
}
router.get('/admin/care/audit',...admin,async(req,res)=>{
 const p=page(req),rows=await AuditLog.find().sort({createdAt:-1}).skip((p.page-1)*p.limit).limit(p.limit),labels=await auditTargets(rows)
 res.json({items:rows.map(r=>({...r.toObject(),target:labels.get(String(r.resourceId))||(r.resource==='content'&&r.details?.title)||''})),...p,total:await AuditLog.countDocuments()})
})
// Replace legacy admin metadata reads to prevent accidental exposure of customer profile/context.
router.get('/admin/users',...admin,async(req,res)=>list(res,User,{role:{$in:['mother','user']}},req,null,'name email role status emailVerified createdAt'))
router.get('/admin/users/:id',...admin,async(req,res)=>{const item=await User.findById(id(req.params.id)).select('name email role status emailVerified createdAt');assert(item,'User not found.',404);res.json({item})})
router.get('/admin/users/export.csv',...admin,(_req,res)=>res.status(403).json({message:'Use the metadata-only Users view.'}))
export default router
