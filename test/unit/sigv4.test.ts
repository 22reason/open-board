import { describe, expect, it } from 'vitest'
import { presign, presignR2Put } from '../../src/storage/sigv4'
import { uploadSigner } from '../../src/storage/uploads'

const creds = {
  accountId: 'acct123',
  bucket: 'open-board',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret',
}
const at = new Date('2026-11-20T10:00:00Z')

describe('SigV4 presigning', () => {
  it('matches the AWS S3 presigned URL example', async () => {
    // docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
    const url = await presign({
      method: 'GET',
      url: 'https://examplebucket.s3.amazonaws.com/test.txt',
      headers: {},
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      service: 's3',
      date: new Date('2013-05-24T00:00:00Z'),
      expiresIn: 86400,
    })
    expect(url).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
        '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request' +
        '&X-Amz-Date=20130524T000000Z&X-Amz-Expires=86400&X-Amz-SignedHeaders=host' +
        '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    )
  })

  it('signs an R2 PUT for one key, one size and type, no overwrite, until it expires', async () => {
    const object = { key: 'attachments/abc/f1', size: 5_000_000, type: 'video/mp4' }
    const { url, headers } = await presignR2Put(creds, object, at, 3600)
    const u = new URL(url)
    expect(u.origin).toBe('https://acct123.r2.cloudflarestorage.com')
    expect(u.pathname).toBe('/open-board/attachments/abc/f1')
    expect(u.searchParams.get('X-Amz-Credential')).toBe('AKIDEXAMPLE/20261120/auto/s3/aws4_request')
    expect(u.searchParams.get('X-Amz-Date')).toBe('20261120T100000Z')
    expect(u.searchParams.get('X-Amz-Expires')).toBe('3600')
    expect(u.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host;if-none-match')
    expect(headers).toEqual({ 'content-type': 'video/mp4', 'if-none-match': '*' })

    const sig = (s: string) => new URL(s).searchParams.get('X-Amz-Signature')
    const base = sig(url)
    expect(base).toMatch(/^[0-9a-f]{64}$/)
    // Each signed part changes the signature, so R2 refuses a request that differs in it.
    for (const other of [
      { ...object, size: object.size + 1 },
      { ...object, key: 'attachments/abc/f2' },
      { ...object, type: 'video/webm' },
    ]) {
      expect(sig((await presignR2Put(creds, other, at, 3600)).url)).not.toBe(base)
    }
    expect(sig((await presignR2Put(creds, object, at, 60)).url)).not.toBe(base)
  })
})

describe('upload signer', () => {
  const bucket = {} as R2Bucket
  const upload = {
    mount: 'https://b.example/api/board',
    id: 'f1',
    key: 'attachments/abc/f1',
    size: 10,
    type: 'text/plain',
    expiresAt: Date.now() + 60_000,
  }

  it('signs nothing without a bucket, or without a secret or credentials', () => {
    expect(uploadSigner({ ADMIN_SECRET: 's' })).toBeNull()
    expect(uploadSigner({ FILES: bucket })).toBeNull()
  })

  it('signs a Worker URL with a secret, and a presigned R2 URL with credentials', async () => {
    const worker = await uploadSigner({ FILES: bucket, ADMIN_SECRET: 's' })!(upload)
    expect(worker.url).toMatch(/^https:\/\/b\.example\/api\/board\/attachments\/uploads\/f1\/data\?key=/)
    expect(worker.headers).toEqual({ 'content-type': 'text/plain' })

    const s3 = await uploadSigner({
      FILES: bucket,
      ADMIN_SECRET: 's',
      R2_ACCESS_KEY_ID: creds.accessKeyId,
      R2_SECRET_ACCESS_KEY: creds.secretAccessKey,
      R2_ACCOUNT_ID: creds.accountId,
      R2_BUCKET: creds.bucket,
    })!(upload)
    expect(new URL(s3.url).host).toBe('acct123.r2.cloudflarestorage.com')
    expect(Number(new URL(s3.url).searchParams.get('X-Amz-Expires'))).toBeGreaterThan(55)
  })
})
