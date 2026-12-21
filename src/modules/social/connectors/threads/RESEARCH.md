# Threads connector: spike R1 notes

Rechecked 2026-12-05 against official Meta documentation. All tests are offline; live acceptance remains
an explicit owner-approved step, not performed during implementation.

## Sources
- Posts: https://developers.facebook.com/docs/threads/posts
- Long-lived tokens: https://developers.facebook.com/docs/threads/get-started/long-lived-tokens
- Get started and permissions: https://developers.facebook.com/docs/threads/get-started
- Access tokens and authorization: https://developers.facebook.com/docs/threads/get-started/get-access-tokens-and-permissions
- Reading posts: https://developers.facebook.com/docs/threads/threads-media
- Insights: https://developers.facebook.com/docs/threads/insights
- Troubleshooting (container status): https://developers.facebook.com/docs/threads/troubleshooting
- Overview, rate limits, publishing limit: https://developers.facebook.com/docs/threads/overview
- Publishing reference (including `alt_text`, `auto_publish_text`): https://developers.facebook.com/documentation/threads/reference/publishing
- User reference (Unix-second history bounds and cursor parameters): https://developers.facebook.com/documentation/threads/reference/user.md
- Profile identity (`GET /me?fields=id`): https://developers.facebook.com/documentation/threads/threads-profiles.md

## Facts used (encoded in `THREADS_CAPABILITIES`)
- Base `https://graph.threads.com/v1.0/`; token endpoints on `https://graph.threads.com/` without version.
- Text 500 characters; emoji counted by UTF-8 bytes. Unicode grapheme segmentation counts emoji sequences
  (including BMP emoji, variation selectors, flags and joined sequences) by their encoded bytes; ordinary
  Ukrainian/English text counts code points. Max 5 unique links. Hidden hyperlink targets are rejected
  rather than silently discarded: put the actual URL in the approved text.
- Carousel 2..20 children, images and videos mixed; a carousel counts as one post. 250 API posts per rolling 24 h (enforced at `threads_publish`); quota readable at `GET /{user}/threads_publishing_limit`.
- Images: JPEG/PNG, 8 MB, aspect <= 10:1, width 320..4096. Video: MOV/MP4, H.264/HEVC, AAC, <= 300 s, <= 1 GB, 23..60 fps, width <= 1920. Dimensions, codec and fps are NOT checked by the module (only MIME type, bytes, duration).
- Flow: `POST /{user}/threads` (media_type TEXT|IMAGE|VIDEO|CAROUSEL; `image_url`/`video_url` must be public; `is_carousel_item=true` for children; `children` comma list) then `POST /{user}/threads_publish?creation_id=`. Docs: wait about 30 s before publishing.
- Container status: `GET /{container}?fields=status,error_message`: IN_PROGRESS, FINISHED, PUBLISHED,
  ERROR, EXPIRED. Poll once per minute for at most five minutes per processing phase; unpublished containers
  expire after 24 hours. All carousel children are created before polling as one batch. The complete attempt
  has an eight-minute pre-publish cutoff, below the advertised ten-minute host timeout. Late scheduler wakes
  cannot publish after this cutoff. `PUBLISHED` before our publish call is ambiguous, never retryable.
- Text creation explicitly sends `auto_publish_text=false`. Only `threads_publish` may cause publication.
  Its successful response ID is the **published media ID**, not a container acceptance ID. No ID, HTTP 408,
  server errors, malformed successes or lost responses mean `outcome_unknown`; no second publish call.
  A successful publish remains successful if the later permalink lookup fails.
- History: `GET /{user}/threads` fields `id,media_type,permalink,text,timestamp,children`; `since`/`until`
  support Unix seconds (confirmed by the user reference), with `until` not later than now and `since` no
  earlier than 1688540400. Bounds are clamped, then filtered locally at millisecond precision. Cursor paging
  uses `paging.cursors.after`, never follows a response's `paging.next` URL, deduplicates boundary posts,
  and fails explicitly on repeated cursors, malformed data or the 200-page limit instead of caching partial
  history. Types include TEXT_POST, IMAGE, VIDEO, CAROUSEL_ALBUM, AUDIO, REPOST_FACADE (reposts excluded).
  Child IDs lacking `media_type` are resolved through the documented single-media endpoint. No media
  files are downloaded; size/duration are unavailable and omitted, never invented.
- Insights: per post `GET /{id}/insights?metric=views,likes,replies,reposts,quotes,shares` (views and shares "in development"); user `GET /{user}/threads_insights?metric=followers_count` (no since/until). Permission `threads_manage_insights`. Individual-metric fallback applies only to explicit unsupported HTTP 400 responses; auth/rate/outage errors propagate, including failures during fallback or follower reads. No available post metrics yields `SOCIAL_STATS_NO_DATA`, not zeros or a silently omitted post.
- `readStats(period)` returns post metrics only. `readAccountStats()` separately returns `{ takenAt,
  followers? }` for the verified configured account; unavailable/invalid follower counts are omitted,
  while an actual API zero remains zero. No synthetic post ID represents an account.
- Permissions: `threads_basic` (all), `threads_content_publish`, `threads_manage_insights`. Not needed: replies scopes.
- Tokens: authorization code valid 1 h, short-lived token 1 h, long-lived 60 days. Exchange `GET /access_token?grant_type=th_exchange_token&client_secret=&access_token=`. Refresh `GET /refresh_access_token?grant_type=th_refresh_token&access_token=`: token must be >= 24 h old and not expired; response `{access_token, token_type, expires_in}`; each refresh restarts 60 days. Refresh needs NO app secret. Expired tokens cannot be refreshed. Permission grants last 90 days (extended by refresh for public profiles; private profiles must re-grant).
- Authorization: `https://threads.com/oauth/authorize?client_id&redirect_uri&scope&response_type=code&state`; exchange `POST https://graph.threads.com/oauth/access_token` (client_id, client_secret, code, grant_type=authorization_code, redirect_uri) returns `{access_token (short-lived), user_id}`. Redirect URI must exactly match one registered in the app.
- Without app review ("advanced access") only users with the Threads Tester role can grant permissions: fine for Oleh's own profile.

## Not documented / uncertain (conservative choices)
- Error codes: the docs do not list them. `classify()` uses Graph conventions (HTTP 401 / code 190 = token, 403 / code 10 / 200-299 = permission, 429 / 4 / 17 / 32 / 613 = rate limit, 5xx = server). Verify during live tests.
- The token is sent as the documented `access_token` parameter (query for GET, form body for POST).
  URLs are never logged or copied to errors. Fetch redirects are forbidden so credentials cannot be
  forwarded to another host; transport exceptions and Graph messages become fixed codes.
- No idempotency key exists in the API. Per-instance in-flight promises coalesce concurrent identical keys;
  published/unknown outcomes are retained. Across restarts the core must persist `publishing` before
  calling the connector and recover it as unknown, never resend.
- The publishing reference confirms `alt_text` for images/videos, maximum 1000 characters; it is sent for
  single media and carousel children and validated before side effects.
- The list of granted permissions has no documented endpoint we found; `health()` probes one cheap call per permission (`threads_basic`: list posts; `threads_content_publish`: publishing limit; `threads_manage_insights`: followers_count) and reports `permissions` (extra field on the report) from the probes that succeeded.
- Health's permission list is inferred from non-mutating capability probes, not a token-debug scope dump.
  Publishing quota is checked and an exhausted quota makes only publishing unavailable. Revoked scopes
  surface from their corresponding probes/publish responses; no probe creates or publishes a post.

## Token persistence and shared integration
`CoreOffer.secrets` is read-only, so a refreshed token cannot be written back to the secrets file by the module. Sanctioned design implemented:
- `TokenVault` (read/write by account id). Default `FileTokenVault(dataDir, workspaceRoot?)`: file
  `threads-<accountId>.token.json`, directory 0700, file 0600, exclusive random staging file, file fsync,
  atomic replace and directory fsync. Rejects symlinks in path ancestors or token files, hardlinked/
  world-readable token files and corrupt records. Never logs; refuses `dataDir` inside `workspaceRoot`.
  The host must provide a runtime-only directory guarded against **all** agent workspaces, not just
  the optional single `workspaceRoot` check.
- Record: `{accessToken, expiresAt, refreshedAt, baseHash}`; `baseHash` is sha256 of the secrets-file token it was derived from. If the secret later changes (setup CLI re-run), the record is ignored, so re-onboarding always wins.
- Without a vault, due `renew()` refuses before refreshing. Failed persistence retains the newer token in
  memory (older disk records cannot override it); health degrades and the next `renew()` retries the write
  **before** its normal not-due check. Restart before a failed write is repaired still requires reconnecting
  if the older credential becomes invalid: no implementation can promise durability after storage failure.
  Read errors/corrupt files fail closed, never silently fall back to stale secrets.
- Concurrent renewals coalesce. The original secrets-token fingerprint is captured before awaiting HTTP,
  so re-onboarding during refresh cannot attach the old account's refresh result to the replacement token.
  Refresh lifetimes must be positive and no longer than 60 days; missing issuance/expiry metadata requires
  setup instead of guessing that a token is old enough. `GET /me` must match configured `user_id` before
  publishing, reading, health probes or an actual refresh.
- Host must call `renew()` daily through core scheduling (no-op until fewer than 20 days remain, and never
  before token age 24 hours), and schedule statistics snapshots itself.
- `ThreadsOptions.waitUntil(epochMs)` must use the shared-core scheduler. `deadline(timeoutMs)` returns
  `{ signal: AbortSignal, cancel(): void }`, also host-owned, for bounded HTTP calls (default budget 30 s).
  The connector contains no `setTimeout`, `setInterval` or `AbortSignal.timeout`. No wait adapter means
  pending processing fails with `SOCIAL_THREADS_SCHEDULER_MISSING`; without a deadline adapter transport
  is unbounded, so production wiring must supply one. Legacy injected `sleep(ms)` remains for tests only.
  Cancel pending waits/deadlines on shutdown; restart recovery must never resume a publish automatically.
  Builtin registration now receives these adapters from the core-backed `ScheduledOperations`; a focused
  Threads test verifies both reach the connector and deadline cancellation runs after each request.
- The connector accepts core-owned `item.url` without uploading/removing it. Otherwise it uploads through
  `env.mediaStore` and removes every owned handle on all completion/error paths. Removal failures rely on
  the media store's expiry/lifecycle backstop. Never log signed URLs.

## Setup CLI must do
1. Ask for app id and app secret (stored as secrets), print the authorize URL, run the setup command's
   HTTPS loopback callback with the exact registered redirect URI, and validate `state`. Plain HTTP
   localhost is not supported by Meta's official sample; see `../../setup/threads.ts` and module instructions.
2. Exchange code for short-lived token + user_id, exchange for long-lived token (needs app secret), write secrets `<id>_access_token`, `<id>_user_id`, `<id>_token_expires_at` (epoch ms), `<id>_token_issued_at` (epoch ms), plus `<id>_app_id`, `<id>_app_secret` (kept only for re-onboarding; the connector itself does not read them).
3. Check the long-lived token's `GET /me` identity before saving `user_id`; check required capabilities
   (threads_basic, threads_content_publish, threads_manage_insights) and report missing ones.

## Onboarding steps for Oleh (plain Ukrainian)
1. Відкрийте developers.facebook.com, зайдіть у свій існуючий застосунок Threads (розділ «Threads API»).
2. У «Use cases» / «Permissions» увімкніть: threads_basic, threads_content_publish, threads_manage_insights.
3. У «App roles» → «Roles» додайте себе як «Threads Tester» (кнопка Add People), потім у Threads: Налаштування → Акаунт → Дозволи для сайтів → прийміть запрошення.
4. У налаштуваннях Threads-застосунку додайте адресу повернення (redirect URI), яку вкаже команда підключення (локальна адреса на вашому комп'ютері).
5. Скопіюйте «Threads App ID» і «Threads App secret» (App settings → Basic) і дайте їх команді підключення, коли вона запитає (у чат їх не надсилайте).
6. Запустіть команду підключення Threads на своєму комп'ютері: відкриється браузер, увійдіть у Threads і погодьте всі три дозволи. Токен ви не копіюєте: команда сама обміняє код на довгий токен і збереже його в локальні секрети.
7. Запустіть social_health: усі три можливості (публікація, історія, статистика) мають бути «готово», термін дії токена видно в звіті. Модуль поновлює токен сам приблизно за 20 днів до кінця; якщо пропустити 60 днів, потрібно повторити крок 6.
8. Для профілю з приватним обліковим записом доступ треба підтверджувати кожні 90 днів.
