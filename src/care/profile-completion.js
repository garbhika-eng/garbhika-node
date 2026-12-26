// The one definition of a complete expert profile. It is computed from saved data every time;
// there is no stored or client-writable "complete" flag.
import { expertServiceTypes } from './credentials.js'

const text = value => typeof value === 'string' && value.trim().length > 0
const userId = profile => String(profile?.user?._id || profile?.user || '')

// Only a photo stored by the upload endpoint, for this same expert, counts. Legacy photoUrl text never does.
export const hasUploadedPhoto = profile => Boolean(profile?.photo?.id && profile.photo.owner && String(profile.photo.owner) === userId(profile))

export function profileCompletion(profile) {
  const rules = [
    ['photo', 'Your own profile photo', hasUploadedPhoto(profile)],
    ['headline', 'Professional role', text(profile?.headline)],
    ['bio', 'Professional biography', text(profile?.bio)],
    ['city', 'City', text(profile?.city)],
    ['languages', 'At least one language', Array.isArray(profile?.languages) && profile.languages.some(text)],
    ['registration', 'Registration number', text(profile?.registration) && profile.registration.trim().length >= 3],
    ['yearsExp', 'Years of experience', Number.isInteger(profile?.yearsExp) && profile.yearsExp >= 0],
    ['serviceTypes', 'At least one service you offer', Array.isArray(profile?.serviceTypes) && profile.serviceTypes.some(type => expertServiceTypes.includes(type))],
  ]
  const missing = rules.filter(rule => !rule[2]).map(([key, label]) => ({ key, label }))
  return { complete: missing.length === 0, missing }
}

export function incompleteProfileError(completion, lead = 'Complete your profile first') {
  const message = lead + ': ' + completion.missing.map(item => item.label.toLowerCase()).join(', ') + '.'
  return Object.assign(new Error(message), { status: 422, userMessage: message, missing: completion.missing })
}

export function assertCompleteProfile(profile, lead) {
  const completion = profileCompletion(profile)
  if (!completion.complete) throw incompleteProfileError(completion, lead)
}

export const publicPhotoPath = profile => hasUploadedPhoto(profile) ? `/api/experts/photos/${profile.photo.id}` : ''

// Database pre-filter for public listings; profileCompletion() remains the final check.
export const completeProfileQuery = () => ({
  'photo.id': { $exists: true, $ne: null },
  headline: /\S/, bio: /\S/, city: /\S/, languages: /\S/, registration: /\S[\s\S]+\S/,
  yearsExp: { $gte: 0 },
  serviceTypes: { $in: expertServiceTypes },
})
