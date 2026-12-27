import mongoose from 'mongoose'
const { Schema } = mongoose
const userRef = { type: Schema.Types.ObjectId, ref: 'User' }

export const CONTENT_TYPES = ['blog', 'glossary', 'kb']

// One collection for blog posts, glossary terms and knowledge base articles.
const contentSchema = new Schema({
  type: { type: String, enum: CONTENT_TYPES, required: true },
  title: { type: String, required: true, maxlength: 140 },
  slug: { type: String, required: true, maxlength: 90 },
  summary: { type: String, default: '', maxlength: 300 },
  body: { type: String, default: '', maxlength: 40000 },
  category: { type: String, default: '', maxlength: 60 },
  tags: { type: [String], default: [] },
  author: { type: String, default: '', maxlength: 80 },
  cover: { type: String, default: '', maxlength: 200 },
  coverAlt: { type: String, default: '', maxlength: 160 },
  order: { type: Number, default: 0 },
  status: { type: String, enum: ['draft', 'published'], default: 'draft' },
  publishedAt: Date,
  readMinutes: { type: Number, default: 1 },
  helpfulYes: { type: Number, default: 0 },
  helpfulNo: { type: Number, default: 0 },
  createdBy: userRef,
  updatedBy: userRef,
}, { timestamps: true })
contentSchema.index({ type: 1, slug: 1 }, { unique: true })
contentSchema.index({ type: 1, status: 1, publishedAt: -1 })
// The public and admin lists sort with English collation; an index is only used when it has the same one.
contentSchema.index({ type: 1, status: 1, publishedAt: -1, _id: -1 }, { name: 'type_status_en', collation: { locale: 'en' } })
contentSchema.index({ type: 1, updatedAt: -1 }, { name: 'type_updated_en', collation: { locale: 'en' } })

// Cover images uploaded for content. They are public by design, unlike every other upload.
const imageSchema = new Schema({
  data: { type: Buffer, required: true },
  width: Number,
  height: Number,
  createdBy: userRef,
}, { timestamps: true })

export const ContentItem = mongoose.models.ContentItem || mongoose.model('ContentItem', contentSchema)
export const ContentImage = mongoose.models.ContentImage || mongoose.model('ContentImage', imageSchema)
