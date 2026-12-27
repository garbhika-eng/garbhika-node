import { uploadPrivate,downloadUrl } from './storage.js'
import { Router } from 'express'
import sharp from 'sharp'
import User from '../models/User.js'
import { transaction } from './transactions.js'
import { Document,Expert,Message,Thread,Job } from './models.js'
import { requireAuth,requireRole } from '../middleware/auth.js'
import { assert,clean } from '../utils/validation.js'
import { encryptBuffer,decryptBuffer } from './security.js'
import { isAdmin } from './policy.js'
import { hasAdminPermission } from '../services/admin-permissions.js'
import { assertClean } from '../services/malware-scan.js'
import { securityEvent } from '../services/security-log.js'
const router=Router()
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png']
const PDF_MIME_TYPE = 'application/pdf'
const PDF_SIGNATURE = Buffer.from('%PDF-')
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
let encodingImage = false

function matchesFileType(buffer, mime) {
  if (mime === PDF_MIME_TYPE) return buffer.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE)
  if (mime === 'image/png') return buffer.subarray(0, 8).equals(PNG_SIGNATURE)
  return buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255
}

function readUpload(body, allowPdf) {
  const { base64, mime } = body
  assert(
    IMAGE_MIME_TYPES.includes(mime) || (allowPdf && mime === PDF_MIME_TYPE),
    allowPdf ? 'Choose a PDF, JPG or PNG file.' : 'Choose a JPG or PNG image.',
    415
  )
  assert(typeof base64 === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(base64), 'Invalid file encoding.')
  const buffer = Buffer.from(base64, 'base64')
  assert(buffer.length > 0 && buffer.length <= MAX_UPLOAD_BYTES, 'File must be between 1 byte and 10 MB.')
  assert(matchesFileType(buffer, mime), 'The file content does not match its file type.')
  return { buffer, mime, name: clean(body.name).replace(/[\\/\r\n]/g, '_').slice(0, 150) || 'attachment' }
}

async function normalizeImage(input) {
  assert(!encodingImage, 'Image processing is busy. Please retry in a moment.', 503)
  encodingImage = true
  try {
    return await sharp(input, { failOn: 'warning', limitInputPixels: 24_000_000 })
      .autoOrient()
      .flatten({ background: '#ffffff' })
      .resize({ width: 4000, height: 4000, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 90, chromaSubsampling: '4:4:4' })
      .toBuffer()
  } catch {
    assert(false, 'Choose a valid JPG or PNG image under 24 megapixels.')
  } finally {
    encodingImage = false
  }
}

async function uploadDocument(req, res, allowPdf) {
  const file = readUpload(req.body, allowPdf)
  await assertClean(req, file.buffer)
  const owner = req.user.id
  assert(await Document.countDocuments({owner}) < 50, 'Document limit reached. Contact support to upload more.', 429)
  const isPdf = file.mime === PDF_MIME_TYPE
  const buffer = isPdf ? file.buffer : await normalizeImage(file.buffer)
  assert(buffer.length <= MAX_UPLOAD_BYTES, 'The processed image exceeds 10 MB. Choose a smaller image.', 413)
  const extension = isPdf ? '.pdf' : '.jpg'
  const name = (file.name.replace(/\.[^.]+$/, '').slice(0, 146) || 'attachment') + extension
  const mime = isPdf ? PDF_MIME_TYPE : 'image/jpeg'
  const s3Key = await uploadPrivate(buffer, mime)
  let document
  try {
    document=await transaction(async session=>{
      const claim=await User.updateOne({_id:owner,status:{$nin:['suspended','deleted']}},{$inc:{documentLockVersion:1}},{session})
      assert(claim.matchedCount,'Account is unavailable.',403)
      assert(await Document.countDocuments({owner}).session(session)<50,'Document limit reached. Contact support to upload more.',429)
      const [created]=await Document.create([{owner,name,mime,size:buffer.length,...(s3Key?{s3Key}:{cipher:encryptBuffer(buffer)})}],{session})
      return created
    })
  } catch(error) {
    // nosemgrep -- reviewed: MongoDB job key, not SQL
    if(s3Key)await Job.updateOne({key:'document-delete:orphan:'+s3Key},{$setOnInsert:{type:'document-delete',payload:{key:s3Key,bucket:process.env.AWS_S3_BUCKET},dueAt:new Date()}},{upsert:true})
    throw error
  }
  res.status(201).json({ document: { _id: document.id, name: document.name, mime: document.mime, size: document.size } })
}

router.post('/care/documents', requireAuth, (req, res) => uploadDocument(req, res, false))
router.post('/expert/profile/verification-image', requireAuth, requireRole('expert'), (req, res) => uploadDocument(req, res, true))
router.get('/care/documents/:id',requireAuth,async(req,res)=>{
 const document=await Document.findById(req.params.id).select('+cipher +s3Key');assert(document,'Document not found.',404)
 let allowed=String(document.owner)===req.user.id
 if(!allowed&&(isAdmin(req.user)||req.user.role==='staff'&&hasAdminPermission(req.user.adminPermissions,'experts.review')))
  allowed=!!await Expert.exists({user:document.owner,'verification.documents.documentId':document.id})
 if(!allowed){const messages=await Message.find({'attachments.documentId':document.id}).distinct('thread');allowed=!!await Thread.exists({_id:{$in:messages},$or:[{mother:req.user.id},{expert:req.user.id}]})}
 assert(allowed,'Document not found.',404)
 if(String(document.owner)!==req.user.id)securityEvent(req,'file.download',{actor:req.user,target:document.id})
 if(document.s3Key)return res.set('Cache-Control','no-store').json({name:document.name,mime:document.mime,url:await downloadUrl(document.s3Key,document.name)})
 res.set('Cache-Control','no-store').json({name:document.name,mime:document.mime,base64:decryptBuffer(document.cipher).toString('base64')})
})
export default router
