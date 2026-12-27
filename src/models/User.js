import mongoose from 'mongoose'
import bcrypt from 'bcryptjs'
const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
      maxlength: 80,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },
    passwordHash: { type: String, required: true, select: false },
    role: { type: String, enum: ['user', 'mother', 'expert', 'admin', 'superadmin', 'staff'], default: 'mother' },
    status: { type: String, enum: ['active','pending','suspended','deleted'], default: 'active' },
    lastLoginAt: Date, interfaceLanguage:{type:String,default:null},
    statusBeforeSuspension: String,
    notificationChannels: {email:{type:Boolean,default:true},inapp:{type:Boolean,default:true},push:{type:Boolean,default:false},whatsapp:{type:Boolean,default:false}}, notificationPhone:String,
    adminUsername: { type: String, default: null, trim: true, lowercase: true },
    adminPermissions: { type: [String], enum: ['overview.read','experts.read','experts.review','bookings.read','bookings.manage','users.read','users.manage','payments.read','payments.refund','inquiries.read','inquiries.manage','moderation.read','moderation.manage','groups.read','groups.manage','payouts.read','audit.read','settings.read','content.read','content.manage'], default: [] },
    envManagedAdmin: { type: Boolean, default: false },
    adminCredentialFingerprint: { type: String, select: false },
    emailVerified: { type: Boolean, default: false },
    verificationMethod: {
      type: String,
      enum: ['brevo', 'development', 'admin', null],
      default: null,
    },
    googleSubject: { type: String, select: false },
    // Second sign-in step (authenticator app). The secret is encrypted; recovery codes are stored as hashes.
    mfaEnabled: { type: Boolean, default: false },
    mfaEnabledAt: Date,
    mfaSecret: { type: String, select: false },
    mfaPending: { type: String, select: false },
    mfaRecovery: { type: [String], select: false, default: undefined },
    mfaLastStep: { type: Number, select: false },
    documentLockVersion: { type: Number, default: 0 },
    tokenVersion: { type: Number, default: 0 },
    termsAcceptedAt: Date,
    termsVersion: String,
    marketingOptIn: { type: Boolean, default: false },
    profile: {
      stage: { type: String, default: '' },
      dueDate: { type: String, default: '' },
      services: { type: [String], default: [] },
      language: { type: String, default: '' },
      context: { type: String, maxlength: 1000, default: '' },
      completed: { type: Boolean, default: false },
    },
    otpHash: { type: String, select: false },
    otpExpires: { type: Date, select: false },
    otpAttempts: { type: Number, default: 0, select: false },
    otpSentAt: { type: Date, select: false },
    otpWindow: { type: Date, select: false },
    otpSendCount: { type: Number, default: 0, select: false },
    resetTokenHash: { type: String, select: false, default: null },
    resetTokenExpires: { type: Date, select: false, default: null },
  },
  { timestamps: true },
)
userSchema.index({ role: 1, status: 1, name: 1 })
userSchema.index({ role: 1, createdAt: -1 })
userSchema.index({ adminUsername: 1 }, { unique: true, partialFilterExpression: { adminUsername: { $type: 'string' } } })
userSchema.index({ googleSubject: 1 }, { unique: true, partialFilterExpression: { googleSubject: { $type: 'string' } } })
userSchema.methods.verifyPassword = function (password) {
  return bcrypt.compare(password, this.passwordHash)
}
userSchema.statics.hashPassword = (password) => bcrypt.hash(password, 12)
export default mongoose.model('User', userSchema)
