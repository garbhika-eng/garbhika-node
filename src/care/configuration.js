import {Settings} from './models.js'
import {plans,redFlags} from './policy.js'
import {useGoogleChoices} from '../config/features.js'
let last=0
export async function loadCarePolicy(force=false){
 if(!force&&Date.now()-last<5000)return
 let google
 for(const setting of await Settings.find({key:{$in:['plans','redFlags','googleFeatures']}})){
  if(setting.key==='googleFeatures')google=setting.value
  if(setting.key==='plans')for(const k of ['sanctuary','village','premium'])if(setting.value?.[k])Object.assign(plans[k],setting.value[k])
  // Baseline safety flags cannot be removed through settings.
  if(setting.key==='redFlags'&&Array.isArray(setting.value))for(const flag of setting.value)if(!redFlags.includes(flag))redFlags.push(flag)
 }
 useGoogleChoices(google)
 last=Date.now()
}
