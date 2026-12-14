# 0009: Attachments in an optional R2 bucket

Status: accepted, 2026-11-20. Narrows the direct uploads row of 0005.

## Context

Files over 4 MB need direct uploads: the client PUTs the bytes to a signed URL and the board only checks what landed. SQLite in the board's DO can't be that target, and a 100 MB body through the DO would hold it awake. R2 can, but turning it on may require a payment method on the account, so it can't be required.

## Decision

- One `FileStore` interface (put, get with a range, head, delete) with two stores: `SqlStore`, the 1 MiB chunks in the board's SQLite, and `R2Store`, over an optional `FILES` binding. With `FILES` bound every new file goes to R2; `attachments.r2_key` says where a row's bytes are, so files stored before keep working.
- Without `FILES`, nothing changes: 4 MB, direct uploads answer 501 `no_direct_uploads`. `wrangler.jsonc` keeps the binding commented out.
- Upload URLs: presigned S3 PUTs straight into R2 when R2 S3 credentials are set (SigV4 on WebCrypto, signing key, `content-length`, `content-type`, `if-none-match: *` and expiry). Otherwise a URL on the Worker, HMAC-signed with a key derived from `UPLOAD_SECRET` or `ADMIN_SECRET`; the Worker streams the body into R2 through a `FixedLengthStream`. Either way the bytes skip the DO.
- R2 downloads skip the DO too: it checks access and answers an internal `x-ob-file` header, and the Worker streams the object with `Range`.
- An unfinished upload is a row in `uploads`; the DO alarm deletes it and its object an hour after its URL expired.

## Consequences

- One binding and no other setup turns on 100 MB attachments; the free plan's 100 MB request body cap is that mode's ceiling.
- The presigned mode is checked against the AWS test vector and by its signed parts, not against R2 itself.
- The Worker now knows two file routes besides `holds()`.
