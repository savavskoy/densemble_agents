# R4 spike: Cloudflare R2 as a `MediaStore` (kind `cloudflare-r2`)

Read 2026-12-05 from the official Cloudflare docs (presigned URLs, tokens and lifecycle pages
re-fetched during setup completion; no authenticated or live R2 requests):
- Presigned URLs: https://developers.cloudflare.com/r2/api/s3/presigned-urls/
- S3 API compatibility: https://developers.cloudflare.com/r2/api/s3/api/
- API tokens: https://developers.cloudflare.com/r2/api/tokens/
- Object lifecycles: https://developers.cloudflare.com/r2/buckets/object-lifecycles/
- Limits: https://developers.cloudflare.com/r2/platform/limits/

## Facts used
- Endpoint `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`; jurisdictional buckets use `<ACCOUNT_ID>.eu.` / `.fedramp.` / `.us.` hosts. Region is `auto`, service `s3`. Path-style (`/<bucket>/<key>`) is used (works with R2; docs recommend it for local use).
- Presigned URLs: SigV4 query-string, methods GET/HEAD/PUT/DELETE, lifetime **1 second to 7 days (604 800 s)**; generated locally with no call to R2; anyone with the URL can use it, repeatedly, until it expires (so it is NOT one-time: "one-time" is approximated by a short TTL plus `remove` right after publishing). Presigned URLs work only on the S3 API domain, not on custom domains. Changing path, method or expiry gives 403 SignatureDoesNotMatch. CORS is only for browsers: not needed.
- S3 operations used: PutObject (implemented; `Expires`/`Content-Type` metadata supported; tagging, ACL, SSE and lifecycle headers are NOT supported, so they are not sent), DeleteObject, ListObjectsV2. DeleteObject of a missing key returns success (we also tolerate 404).
- Single-part PUT limit: **5 GiB**; the store refuses larger files (`SOCIAL_MEDIA_TOO_LARGE`). Multipart upload is not implemented (not needed for network media limits). One write per second per key is the limit; keys are unique.
- Expiry: the object itself does not expire from a header. `Expires` is only HTTP cache metadata (sent as a hint). The real safety net is a **bucket lifecycle rule** (delete after N days). Granularity is whole days (docs examples), deletion happens typically within 24 h after the expiry time; managing rules needs the `Workers R2 Storage Write` permission group (done once by Oleh in the dashboard).
- Token permissions: "Object Read & Write" scoped to one bucket allows read, write and list of objects in that bucket (S3 API only). This is all the store needs (PUT, DELETE, GET via presign, list for `check`). It cannot create buckets or change lifecycle rules.
- After creating a token the dashboard shows Access Key ID, Secret Access Key (shown once) and the endpoint.

## Decisions
- Payload signing: R2 docs show `UNSIGNED-PAYLOAD` only in the presigned example and do not explain it for header-signed PUT. To avoid depending on it, `put` hashes the file by streaming (pass 1, no full read into memory), then streams the PUT with the real sha256 and `Content-Length` (pass 2, Node `fetch` with `duplex: "half"`, verified locally against a plain HTTP server). Presigned GET uses `UNSIGNED-PAYLOAD`, as in the docs.
- Key: `social-temp/<128-bit random hex><ext>`, ext from a small mime map else `.bin`. Handle = key; `remove` ignores handles not matching that exact pattern (cannot delete anything else).
- `check()`: signed ListObjectsV2 (`max-keys=1`, prefix) then a 1-byte probe PUT and DELETE.
  Setup, explicit/periodic health and media preflight may invoke it. A PUT whose answer is lost
  also attempts DELETE. If deletion fails, check reports failure; lifecycle remains the fallback.
- Fixed codes: 401/403 -> `SOCIAL_MEDIA_STORE_CREDENTIALS_INVALID` (S3 code `RequestTimeTooSkewed` -> `..._CLOCK_SKEW`); `NoSuchBucket`/404 -> `..._BUCKET_MISSING`; fetch failure/timeout -> `..._NETWORK_DOWN`; 408/429/5xx -> existing `SOCIAL_MEDIA_STORE_UNAVAILABLE`; other -> `..._REJECTED`; bad ttl -> `..._TTL_INVALID`; bad options -> `..._OPTIONS_INVALID`; no secrets -> `..._SECRETS_MISSING`. Only the status and the `<Code>` of the S3 error are read; response bodies, URLs and signatures never enter errors.
- A failed PUT (network error after sending) triggers best-effort DELETE of that key. This cannot
  guarantee no orphan when deletion also fails; the bucket lifecycle rule is still required.
- Endpoint validation restricts the R2 implementation to account S3 API hosts, including supported
  jurisdiction suffixes; no credentials, fragments, nonstandard ports or custom-domain endpoints.
  Other providers belong behind a separate `MediaStore` implementation. Signed requests reject redirects.

## SigV4 verification
`tests/r2/sigv4.test.ts` checks fixed AWS S3 worked-example signatures (GET Object with Range,
PUT Object `test$file.text`, GET `?lifecycle`, GET `?max-keys=2&prefix=J`, presigned GET 86400 s;
public AWS example credentials). These are deterministic regression vectors, not proof of live
R2 interoperability. The fake-S3 tests cover streaming, expiry, tamper rejection and cleanup,
including an upload that lands before its response is lost. No live R2 request has been performed.

## Open questions
1. Live R2 not exercised (no account here). Risks: R2 rejecting the `Expires` header format (RFC 7231 date is used), or the 1-byte probe; both are covered by `check()` giving a fixed code.
2. Presigned URL is reusable until TTL, not truly one-time. Threads fetches it within minutes; service passes `MEDIA_TTL_SECONDS` and removes handles after publishing.
3. With the recommended one-day rule, deletion is typically within another 24 hours after expiry,
   but Cloudflare does not promise a hard two-day maximum. Presigned access expiry is independent
   of object deletion.

## Setup for Oleh (plain Ukrainian)
1. Зайдіть на dash.cloudflare.com, меню **R2 object storage**. Якщо R2 ще не підключено, увімкніть та перевірте поточний тариф і умови оплати.
2. **Create bucket**: назва, наприклад `densemble-social-temp`, регіон за замовчуванням. Не вмикайте публічний доступ (r2.dev і custom domain не потрібні).
3. Відкрийте bucket, вкладка **Settings**, розділ **Object Lifecycle Rules**, **Add rule**: префікс `social-temp/`, видаляти об'єкти через **1 день**, **Save changes**. Це страховка: модуль і так видаляє файли одразу після публікації.
4. Вернувшись на сторінку R2 Overview, у блоці Account Details натисніть **Manage** біля **API Tokens**, потім **Create Account API token**. Права: **Object Read & Write**, доступ лише до цього bucket. Створіть.
5. Скопіюйте **Access Key ID** і **Secret Access Key** (секрет показується один раз) і endpoint виду `https://<account id>.r2.cloudflarestorage.com` (account id також видно в адресі dashboard та в Account Details).
6. Ключі вводьте тільки в команді підключення на своєму комп'ютері (не в чаті).
   Команда збереже ключі в локальних секретах, а endpoint і bucket виведе як налаштування,
   які власник додає сам; конфігурацію автоматично не змінює.

## Secrets (global to the store, not per social account)
`r2_access_key_id`, `r2_secret_access_key` (read through `env.secrets.get`).

## Settings snippet (`modules.social.settings` in config.local.json)
```json
"mediaStore": {
  "kind": "cloudflare-r2",
  "options": { "endpoint": "https://<account id>.r2.cloudflarestorage.com", "bucket": "densemble-social-temp" }
}
```

## What the setup command must ask for
1. Endpoint (validate: `https://`, host ends with `r2.cloudflarestorage.com`, no path).
2. Bucket name (lower-case letters, digits, hyphens, 3-63).
3. Access Key ID and Secret Access Key (hidden input; saved as `r2_access_key_id`, `r2_secret_access_key`).
4. Then run `check()` (list, write probe, delete) and show only the fixed code's Ukrainian cause and fix on failure; remind Oleh to add the 1-day lifecycle rule (step 3), since it cannot be verified with Object Read & Write.
