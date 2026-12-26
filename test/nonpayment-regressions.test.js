import test from 'node:test'
import assert from 'node:assert/strict'
import {portalForRole, portalForRequest, readRefreshCookie, refreshCookieName} from '../src/care/session-portals.js'
import {hasAdminPermission,permissionForAdminRequest} from '../src/services/admin-permissions.js'
import {bookingReadiness} from '../src/care/bookability.js'
import {processCredentialReminders} from '../src/care/credentials.js'
import {completeFields} from './complete-profile.js'
test('portal refresh cookies differ and origin determines privileged portal',()=>{
 const raw='a'.repeat(80), expert='b'.repeat(80)
 const req={headers:{cookie:refreshCookieName('mother')+'='+raw+'; '+refreshCookieName('expert')+'='+expert},get:key=>key==='origin'?'https://expert.garbhika.com':key==='x-garbhika-portal'?'mother':undefined}
 assert.equal(portalForRole('superadmin'),'admin')
 assert.equal(portalForRequest(req),'expert')
 assert.equal(readRefreshCookie(req),expert)
 assert.equal(readRefreshCookie(req,'mother'),raw)
 assert.equal(readRefreshCookie(req,'admin'),null)
})
test('booking staff get only the required customer lookup permission',()=>{
 assert.equal(hasAdminPermission(['bookings.manage'],permissionForAdminRequest('GET','/admin/care/customers')),true)
 assert.equal(hasAdminPermission(['bookings.manage'],permissionForAdminRequest('GET','/admin/care/users')),false)
 assert.equal(hasAdminPermission(['users.read'],permissionForAdminRequest('GET','/admin/care/customers')),true)
})
test('expert readiness requires Meet connection',()=>{
 const profile={...completeFields('u1'),accepting:true,verification:{status:'approved'}}
 const user={status:'active'},service=[{active:true,type:'guidance',title:'Guidance',durationMin:30,priceInr:1000}]
 const availability={weekly:[{start:'09:00',end:'17:00'}],allowInstant:true}
 assert.equal(bookingReadiness(profile,user,service,availability,Date.now(),false).listed,false)
 assert.equal(bookingReadiness(profile,user,service,availability,Date.now(),true).listed,true)
})
test('qualification reminder for one service is not suppressed by another',async()=>{
 const notices=[]
 const now=Date.parse('2030-01-01T00:00:00Z')
 const profile={id:'e',user:'u',verification:{status:'approved',documents:[
  {documentId:'first',kind:'service_qualification',serviceType:'yoga',status:'verified',expiresOn:'2030-01-03'},
  {documentId:'other',kind:'service_qualification',serviceType:'nutrition',status:'verified',expiresOn:'2032-01-01'}]}}
 await processCredentialReminders({now,Expert:{find:async()=>[profile]},User:{find:()=>({select:async()=>[]})},alert:async(...args)=>notices.push(args)})
 assert.equal(notices.length,1)
 assert.equal(notices[0][4].documentId,'first')
})
