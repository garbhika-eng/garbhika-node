import mongoose from 'mongoose'

const interests = [
  'Garbh Sanskar',
  'Pregnancy yoga',
  'Pregnancy nutrition',
  'Psychological support',
  'Mental wellness',
  'Pregnancy guidance',
  'Community support',
]

// Fixed consultation times. A booking takes one expert + day + time slot.
const timeSlots = ['09:00', '10:30', '12:00', '14:00', '15:30', '17:00']
const statuses = ['held','requested','proposed','confirmed','in_progress','completed','cancelled','cancelled_by_mother','cancelled_by_expert','cancelled_by_admin','declined','expired','no_show_mother','no_show_expert','no_show_both']
const activeStatuses = ['requested', 'held', 'confirmed', 'in_progress']

const bookingSchema = new mongoose.Schema(
  {
    mother: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    expert: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    service: { type: mongoose.Schema.Types.ObjectId, ref: 'Service' },
    mode: { type: String, enum: ['instant','request'] },
    startAt: Date, endAt: Date, durationMin: Number,
    reservedMinutes: { type: [Number], default: undefined, select: false },
    meeting: {
      revision: String,
      state: { type: String, enum: ['pending', 'ready', 'cancelled'] },
      url: String,
      notice: { type: String, enum: ['confirmed', 'rescheduled', 'reassigned'] },
      noticePending: Boolean,
    },
    retiredMeetings: {
      type: [{ _id: false, revision: String, expert: { type: mongoose.Schema.Types.ObjectId, ref: 'User' } }],
      default: undefined,
      select: false,
    },
    request: { date: String, window: String, noteCipher: String, expiresAt: Date },
    proposals: [Date], holdUntil: Date, rescheduled: { type: Boolean, default: false },
    payment: { kind: String, amount: Number, orderId: String, paymentId: String, status: String, captured: Boolean, creditUsed: Boolean, refundedInr: {type:Number,default:0}, refundFraction: Number, refundState: String, refundReason: String, refunded: { type:Boolean, default:false } },
    roomId: String, roomUrl: String, attendance: { motherJoinAt: Date, expertJoinAt: Date, motherLeaveAt: Date, expertLeaveAt: Date },
    cancel: { by: String, at: Date, reason: String }, payoutId: { type: mongoose.Schema.Types.ObjectId, ref:'Payout' },
    noteReminderAt: Date, // when the missing-session-note check last dealt with this booking
    name: { type: String, required: true, trim: true, maxlength: 80 },
    intakeCipher: { type: String, select: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    termsAcceptedAt: Date, cancellationPolicyVersion: { type: String, trim: true, default: '2026-11-28' },
    email: { type: String, required: true, lowercase: true, trim: true },
    preferredDate: { type: Date, required: true },
    dateKey: { type: String, required: true },
    timeSlot: { type: String, required: true },
    expertKey: { type: String, required: true },
    notes: { type: String, trim: true, maxlength: 3000, default: '' },
    interests: [{ type: String, enum: interests }],
    expertId: { type: String, trim: true, default: null },
    expertName: { type: String, trim: true, maxlength: 120, default: null },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    status: { type: String, enum: statuses, default: 'requested', index: true },
  },
  {
    timestamps: true,
    toJSON: {
      transform(_document, booking) {
        delete booking.reservedMinutes
        delete booking.retiredMeetings
        return booking
      },
    },
  }
)

// Database-level guard: two active bookings cannot take the same expert, day and time slot, even under concurrent requests.
bookingSchema.index(
  { expertKey: 1, dateKey: 1, timeSlot: 1 },
  { unique: true, partialFilterExpression: { status: { $in: activeStatuses } } }
)

bookingSchema.index(
  { expertKey: 1, reservedMinutes: 1 },
  {
    name: 'booking_minutes',
    unique: true,
    partialFilterExpression: {
      status: { $in: ['held', 'confirmed', 'in_progress'] },
      'reservedMinutes.0': { $exists: true },
    },
  },
)

bookingSchema.index({ expert: 1, dateKey: 1, status: 1 })
bookingSchema.index({ expert: 1, startAt: 1, status: 1 })
bookingSchema.index({ mother: 1, status: 1, startAt: 1, endAt: 1 })
// For the other lookups the API and its background work make (see audit/api/query-plans.mjs).
bookingSchema.index({ user: 1, preferredDate: -1 }, { sparse: true })
bookingSchema.index({ createdAt: -1 })
bookingSchema.index({ service: 1 }, { sparse: true })
bookingSchema.index({ 'payment.orderId': 1 }, { sparse: true })
bookingSchema.index({ 'payment.refundState': 1 }, { sparse: true })
bookingSchema.index({ 'retiredMeetings.expert': 1 }, { sparse: true })
bookingSchema.index({ 'retiredMeetings.0': 1 }, { sparse: true })

export { interests, timeSlots, statuses, activeStatuses }
export default mongoose.model('Booking', bookingSchema)
