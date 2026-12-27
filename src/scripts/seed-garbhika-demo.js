// Create 7 customer and 11 expert demo accounts for local/staging review.
// Run from the backend folder: node src/scripts/seed-garbhika-demo.js
// This script refuses production and refuses to overwrite any existing account.
import 'dotenv/config'
import { randomBytes } from 'node:crypto'
import mongoose from 'mongoose'
import User from '../models/User.js'
import { Mother, Expert, Service, Availability } from '../care/models.js'
import Booking from '../models/Booking.js'

if (process.env.NODE_ENV === 'production') {
  console.error('Demo seeding is disabled in production.')
  process.exit(1)
}

const uri = process.env.MONGODB_URI
if (!uri) throw new Error('MONGODB_URI is required. Set it in the backend .env file.')
// No password is written in the code: set SEED_PASSWORD, or a random one is created and printed once.
const password = process.env.SEED_PASSWORD || 'Gb-' + randomBytes(9).toString('base64url')
const serviceLabels = {
  garbh: 'Garbh Sanskar & Coaching', yoga: 'Pregnancy Yoga', nutrition: 'Pregnancy Nutrition',
  psych: 'Psychological Support', mental: 'Mental Wellness', guidance: 'Pregnancy Guidance', lactation: 'Lactation Support',
}
const customers = [
  ['Aarohi','Sharma'],['Anaya','Mehta'],['Diya','Kapoor'],['Ira','Patel'],
  ['Kavya','Rao'],['Meera','Singh'],['Saanvi','Gupta'],
]
// Approved experts are ready to book; the last four are pending to exercise admin review.
// Expertise counts intentionally range from one to four services.
const experts = [
  {first:'Tushar',last:'Sharma',title:'Prenatal Wellness Coach',services:['garbh']},
  {first:'Bharat',last:'Sharma',title:'Prenatal Yoga Instructor',services:['yoga','nutrition']},
  {first:'Aditi',last:'Verma',title:'Clinical Psychologist',services:['psych','mental','guidance']},
  {first:'Priya',last:'Malhotra',title:'Maternal Health Specialist',services:['garbh','yoga','nutrition','lactation']},
  {first:'Nisha',last:'Kapoor',title:'Pregnancy Nutritionist',services:['nutrition']},
  {first:'Rhea',last:'Nair',title:'Lactation Consultant',services:['lactation','mental']},
  {first:'Ishita',last:'Desai',title:'Pregnancy Guidance Expert',services:['guidance','garbh','psych']},
  {first:'Karan',last:'Joshi',title:'Garbh Sanskar Educator',services:['garbh','guidance']},
  {first:'Sana',last:'Khan',title:'Yoga and Wellness Coach',services:['yoga']},
  {first:'Neha',last:'Iyer',title:'Maternal Nutrition Expert',services:['nutrition','lactation','mental']},
  {first:'Ritika',last:'Das',title:'Counselling Psychologist',services:['psych','mental']},
]
const interestLabel = {garbh:'Garbh Sanskar',yoga:'Pregnancy yoga',nutrition:'Pregnancy nutrition',psych:'Psychological support',mental:'Mental wellness',guidance:'Pregnancy guidance'}
const dayKey = (offset) => {
  const today = new Date(Date.now() + 330 * 60000)
  return new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + offset)).toISOString().slice(0, 10)
}

await mongoose.connect(uri)
try {
  const allEmails=[...customers.map(([first])=>`${first.toLowerCase()}@garbhika.com`),...experts.map(({first})=>`${first.toLowerCase()}@garbhika.com`)]
  const conflicts=await User.find({email:{$in:allEmails}}).select('email')
  if(conflicts.length) throw new Error(`No data was changed. These demo emails already exist: ${conflicts.map(x=>x.email).join(', ')}. Use a clean local/staging database or change the names in this script.`)

  const passwordHash=await User.hashPassword(password)
  const seededCustomers=[]
  for(const [index,[first,last]] of customers.entries()){
    const user=await User.create({name:`${first} ${last}`,email:`${first.toLowerCase()}@garbhika.com`,passwordHash,role:'mother',status:'active',emailVerified:true,verificationMethod:'admin',termsAcceptedAt:new Date(),termsVersion:'demo',profile:{stage:index%2?'Pregnant':'Planning pregnancy',language:'English',services:[],completed:true}})
    const mother=await Mother.create({user:user.id,stage:index%2?'pregnant':'ttc',language:'English',plan:'village',credits:4,consents:{terms:true,privacy:true,shareMedical:false,whatsapp:false}})
    seededCustomers.push({user,mother})
  }

  const seededExperts=[]
  for(const [index,expertData] of experts.entries()){
    const approved=index<7, selected=expertData.services
    const user=await User.create({name:`${expertData.first} ${expertData.last}`,email:`${expertData.first.toLowerCase()}@garbhika.com`,passwordHash,role:'expert',status:approved?'active':'pending',emailVerified:true,verificationMethod:'admin',termsAcceptedAt:new Date(),termsVersion:'demo'})
    const documents=approved?[
      {kind:'identity',name:'Demo identity record (placeholder)',status:'verified',submittedAt:new Date(),verifiedAt:new Date(),reviewReason:'Demo seed verification record.'},
      {kind:'degree',name:'Demo degree record (placeholder)',status:'verified',submittedAt:new Date(),verifiedAt:new Date(),reviewReason:'Demo seed verification record.'},
      ...selected.map(serviceType=>({kind:'service_qualification',serviceType,name:`Demo ${serviceLabels[serviceType]} qualification record (placeholder)`,status:'verified',submittedAt:new Date(),verifiedAt:new Date(),reviewReason:'Demo seed verification record.'})),
    ]:[]
    const profile=await Expert.create({user:user.id,headline:expertData.title,bio:`${expertData.title} supporting pregnancy and postpartum wellbeing. Demo profile for reviewing the Garbhika expert directory and booking flow.`,city:['Delhi','Mumbai','Bengaluru','Pune'][index%4],languages:['English','Hindi'],yearsExp:3+(index%9),registration:`DEMO-${String(index+1).padStart(3,'0')}`,serviceTypes:selected,verification:{status:approved?'approved':'pending',documentPolicyVersion:3,documents,checks:approved?[true,true,true,true,true]:[false,false,false,false,false],reviewAttested:approved,submittedAt:new Date(),...(approved?{reviewedAt:new Date(),reason:'Demo seed approval.'}:{})},accepting:approved,rating:4.6+(index%4)*0.1,reviewCount:8+index})
    const createdServices=[]
    if(approved){
      for(const [serviceIndex,type] of selected.entries()) createdServices.push(await Service.create({expert:user.id,type,title:serviceLabels[type],durationMin:serviceIndex%2?45:30,priceInr:800+serviceIndex*200,active:true}))
      await Availability.create({expert:user.id,weekly:Array.from({length:7},(_,dow)=>({dow,start:'09:00',end:'17:00'})),overrides:[],bufferMin:15,minNoticeH:1,windowDays:28,maxPerDay:8,allowInstant:true,allowRequests:true})
    }
    if(!profile) throw new Error(`Failed to create expert profile for ${expertData.first}.`)
    seededExperts.push({user,profile,services:createdServices})
  }

  // Three future confirmed demo sessions use customer membership credits.
  for(const [index,selection] of [[0,0,0,'10:30'],[1,2,0,'14:00'],[2,3,1,'12:00']].entries()){
    const [customerIndex,expertIndex,serviceIndex,time]=selection
    const customer=seededCustomers[customerIndex],expert=seededExperts[expertIndex],service=expert.services[serviceIndex]||expert.services[0]
    const dateKeyValue=dayKey(index+2),startAt=new Date(`${dateKeyValue}T${time}:00+05:30`),endAt=new Date(+startAt+service.durationMin*60000)
    const used=await Mother.updateOne({_id:customer.mother.id,credits:{$gt:0}},{$inc:{credits:-1}})
    if(!used.modifiedCount) throw new Error(`Could not allocate a demo membership credit to ${customer.user.email}.`)
    await Booking.create({mother:customer.user.id,user:customer.user.id,expert:expert.user.id,service:service.id,mode:'instant',startAt,endAt,durationMin:service.durationMin,name:customer.user.name,email:customer.user.email,preferredDate:startAt,dateKey:dateKeyValue,timeSlot:time,expertKey:String(expert.user.id),expertId:String(expert.user.id),expertName:expert.user.name,notes:'Demo booking for reviewing the customer and expert session screens.',interests:interestLabel[service.type]?[interestLabel[service.type]]:[],status:'confirmed',termsAcceptedAt:new Date(),cancellationPolicyVersion:'2026-11-28',payment:{kind:'credit',amount:service.priceInr,status:'credit_used',captured:true,creditUsed:true,refunded:false}})
  }

  // Two time requests make the pending booking workflow visible in the dashboards.
  for(const [index,selection] of [[3,1,0,'afternoon'],[4,5,0,'evening']].entries()){
    const [customerIndex,expertIndex,serviceIndex,window]=selection
    const customer=seededCustomers[customerIndex],expert=seededExperts[expertIndex],service=expert.services[serviceIndex]||expert.services[0]
    const dateKeyValue=dayKey(index+5),requestKey=`request-demo-${index+1}-${Date.now()}`
    await Booking.create({mother:customer.user.id,user:customer.user.id,expert:expert.user.id,service:service.id,mode:'request',durationMin:service.durationMin,name:customer.user.name,email:customer.user.email,preferredDate:new Date(`${dateKeyValue}T12:00:00+05:30`),dateKey:dateKeyValue,timeSlot:requestKey,expertKey:String(expert.user.id),expertId:String(expert.user.id),expertName:expert.user.name,notes:'Demo time request for reviewing the booking workflow.',interests:interestLabel[service.type]?[interestLabel[service.type]]:[],status:'requested',termsAcceptedAt:new Date(),cancellationPolicyVersion:'2026-11-28',request:{date:dateKeyValue,window,expiresAt:new Date(Date.now()+2*86400000)},payment:{kind:'paid',amount:service.priceInr,status:'pending',captured:false,creditUsed:false,refunded:false}})
  }
  console.log('Created 7 customers and 11 experts (7 approved/bookable, 4 pending), plus 3 confirmed sessions and 2 time requests.')
  console.log(`Shared demo password: ${process.env.SEED_PASSWORD ? '(from SEED_PASSWORD)' : password}`)
  console.log('Demo verification documents are placeholders; replace them with real documents before production use.')
} finally {
  await mongoose.disconnect()
}
