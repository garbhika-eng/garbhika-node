import { randomBytes } from 'node:crypto'
let client
async function s3(){if(!client){const {S3Client}=await import('@aws-sdk/client-s3');client=new S3Client({region:process.env.AWS_REGION||'ap-south-1'})}return client}
export async function uploadPrivate(buffer,mime){
 if(!process.env.AWS_S3_BUCKET)return null
 if(!process.env.AWS_KMS_KEY_ID)throw Object.assign(new Error('Configure AWS_KMS_KEY_ID for private S3 documents.'),{status:503})
 const {PutObjectCommand}=await import('@aws-sdk/client-s3'),key='garbhika/private/'+randomBytes(24).toString('hex')
 await (await s3()).send(new PutObjectCommand({Bucket:process.env.AWS_S3_BUCKET,Key:key,Body:buffer,ContentType:mime,ServerSideEncryption:'aws:kms',SSEKMSKeyId:process.env.AWS_KMS_KEY_ID}));return key
}
export async function readPrivate(key){const {GetObjectCommand}=await import('@aws-sdk/client-s3');const object=await (await s3()).send(new GetObjectCommand({Bucket:process.env.AWS_S3_BUCKET,Key:key}));return Buffer.from(await object.Body.transformToByteArray())}
export async function downloadUrl(key,name){const {GetObjectCommand}=await import('@aws-sdk/client-s3'),{getSignedUrl}=await import('@aws-sdk/s3-request-presigner');return getSignedUrl(await s3(),new GetObjectCommand({Bucket:process.env.AWS_S3_BUCKET,Key:key,ResponseContentDisposition:`attachment; filename="${name.replace(/["\\\r\n]/g,'_')}"`}),{expiresIn:60})}
export async function loadHealthKey(){if(!process.env.HEALTH_DATA_KMS_CIPHERTEXT)return;const {KMSClient,DecryptCommand}=await import('@aws-sdk/client-kms'),kms=new KMSClient({region:process.env.AWS_REGION||'ap-south-1'}),data=await kms.send(new DecryptCommand({CiphertextBlob:Buffer.from(process.env.HEALTH_DATA_KMS_CIPHERTEXT,'base64'),...(process.env.AWS_KMS_KEY_ID?{KeyId:process.env.AWS_KMS_KEY_ID}:{})}));if(data.Plaintext?.length!==32)throw new Error('KMS health key must decrypt to exactly 32 bytes.');process.env.HEALTH_DATA_KEY=Buffer.from(data.Plaintext).toString('hex')}

export async function deletePrivate(key, bucket=process.env.AWS_S3_BUCKET) {
 if(!bucket||typeof key!=='string'||!key.startsWith('garbhika/private/'))throw new Error('Private storage deletion configuration is missing.')
 const { ListObjectVersionsCommand, DeleteObjectCommand }=await import('@aws-sdk/client-s3')
 const client=await s3()
 // Delete the exact object, not other objects sharing a prefix; purge versions
 // and delete markers. The job is retry-safe and requires version-list/delete permissions.
 let keyMarker,versionMarker
 do {
   const page=await client.send(new ListObjectVersionsCommand({Bucket:bucket,Prefix:key,KeyMarker:keyMarker,VersionIdMarker:versionMarker}))
   for(const entry of [...(page.Versions||[]),...(page.DeleteMarkers||[])]) if(entry.Key===key)
     await client.send(new DeleteObjectCommand({Bucket:bucket,Key:key,VersionId:entry.VersionId}))
   keyMarker=page.IsTruncated?page.NextKeyMarker:undefined
   versionMarker=page.IsTruncated?page.NextVersionIdMarker:undefined
 } while(keyMarker)
}
