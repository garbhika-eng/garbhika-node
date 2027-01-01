import { Types } from 'mongoose'
import Booking from '../models/Booking.js'
import { Job } from './models.js'
import { deleteSessionEvent, sessionMeetUrl } from './google.js'
import { googleMeetEnabled } from '../config/features.js'

const active = ['confirmed', 'in_progress']
const titles = { confirmed: 'Session confirmed', rescheduled: 'Session rescheduled', reassigned: 'Your session expert has changed' }

export function newMeeting(notice = 'confirmed') {
  return { revision: String(new Types.ObjectId()), state: 'pending', notice, noticePending: true }
}

export function retireMeeting(booking) {
  return booking.meeting?.revision
    ? { $push: { retiredMeetings: { revision: booking.meeting.revision, expert: booking.expert } } }
    : {}
}

export async function queueMeeting(booking) {
  const revision = booking.meeting?.revision
  if (!revision) return
  await Job.updateOne({ key: 'meet:' + revision }, { $setOnInsert: {
    type: 'meet', payload: { bookingId: booking.id, revision }, dueAt: new Date(),
  } }, { upsert: true })
}

export async function reconcileMeetingJobs(now) {
  const pending = await Booking.find({
    status: { $in: active }, endAt: { $gt: now }, 'meeting.noticePending': true,
  }).select('meeting').sort({ startAt: 1 }).limit(100)
  for (const booking of pending) await queueMeeting(booking)
  const retired = await Booking.find({ 'retiredMeetings.0': { $exists: true } }).select('+retiredMeetings').limit(100)
  for (const booking of retired) {
    for (const { revision, expert } of booking.retiredMeetings) {
      await Job.updateOne({ key: 'meet-delete:' + revision }, { $setOnInsert: {
        type: 'meet-delete', payload: { bookingId: booking.id, revision, expert }, dueAt: now,
      } }, { upsert: true })
    }
  }
}

export async function syncMeeting({ bookingId, revision }, alert) {
  const current = { _id: bookingId, status: { $in: active }, 'meeting.revision': revision, endAt: { $gt: new Date() } }
  const booking = await Booking.findOne(current)
  if (!booking) return

  let url = booking.meeting.url
  // Google was switched off before this link was made: the session moves to the built-in call.
  if (!url && !googleMeetEnabled()) {
    const moved = await Booking.updateOne(current, { $unset: { meeting: 1 } })
    if (!moved.matchedCount) return
    for (const user of [booking.mother, booking.expert]) {
      await alert(user, 'booking.' + booking.meeting.notice, titles[booking.meeting.notice],
        'Your session details are ready. Join from your Garbhika dashboard.', { bookingId }, `meet:${revision}:${user}`)
    }
    return
  }
  if (!url) {
    url = await sessionMeetUrl(booking)
    const saved = await Booking.updateOne(current, { $set: { 'meeting.state': 'ready', 'meeting.url': url } })
    if (!saved.matchedCount) {
      const sameMeeting = await Booking.exists({ _id: bookingId, 'meeting.revision': revision, 'meeting.state': { $ne: 'cancelled' } })
      if (!sameMeeting) await deleteSessionEvent(booking.expert, revision)
      return
    }
  }

  const notice = booking.meeting.notice
  for (const user of [booking.mother, booking.expert]) {
    await alert(user, 'booking.' + notice, titles[notice], 'Your session details and Google Meet link are ready.', {
      bookingId,
      meetingRevision: revision,
    }, `meet:${revision}:${user}`)
  }
  await Booking.updateOne(current, { $set: { 'meeting.noticePending': false } })
}

export async function removeMeeting({ bookingId, expert, revision }) {
  const creating = await Job.exists({ key: 'meet:' + revision, doneAt: null, lockedUntil: { $gt: new Date() } })
  if (creating) throw new Error('Waiting for Google Calendar creation to finish before removing the event.')
  await deleteSessionEvent(expert, revision)
  await Booking.updateOne({ _id: bookingId }, { $pull: { retiredMeetings: { revision } } })
}
