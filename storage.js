require("dotenv").config({ quiet: true });

const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

/*
 * Object/blob storage (Amazon S3 or any S3-compatible service).
 * Settings come from environment variables, never from the code:
 *   S3_BUCKET                 bucket name (storage is switched off when this is empty)
 *   S3_REGION                 e.g. ap-southeast-1   (default us-east-1)
 *   S3_ENDPOINT               only for non-AWS services (Cloudflare R2, Backblaze B2, MinIO ...)
 *   AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY   access key of a user that may only use this bucket
 * The bucket must stay PRIVATE. Files are read through short-lived signed links.
 */
const bucket = process.env.S3_BUCKET || "";
const enabled = Boolean(bucket);
const SIGNED_URL_SECONDS = 300;

const client = enabled
  ? new S3Client({
      region: process.env.S3_REGION || "us-east-1",
      endpoint: process.env.S3_ENDPOINT || undefined,
      forcePathStyle: Boolean(process.env.S3_ENDPOINT)
    })
  : null;

function need() {
  if (!client) throw Object.assign(new Error("File storage is not configured."), { code: "STORAGE_OFF" });
  return client;
}

module.exports = {
  enabled,
  SIGNED_URL_SECONDS,

  // Upload (create/replace) one object.
  put: (key, body, contentType) =>
    need().send(new PutObjectCommand({
      Bucket: bucket, Key: key, Body: body, ContentType: contentType, ContentLength: body.length,
      CacheControl: "private, max-age=0"
    })),

  // Retrieve: a temporary link that lets the browser read this one object.
  signedUrl: key =>
    getSignedUrl(need(), new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: SIGNED_URL_SECONDS }),

  remove: key => need().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
};
