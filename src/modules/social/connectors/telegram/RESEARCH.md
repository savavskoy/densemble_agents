# Telegram connector: research notes (R3), read 2026-12-05

## Sources read
- Bot API reference: https://core.telegram.org/bots/api (sendMessage, sendPhoto, sendVideo, sendMediaGroup, getChatMember, ChatMemberAdministrator, MessageEntity, ResponseParameters, "Sending files")
- Bots FAQ: https://core.telegram.org/bots/faq (file sizes, flood limits)
- API ids and rules: https://core.telegram.org/api/obtaining_api_id
- RPC errors: https://core.telegram.org/api/errors ; https://core.telegram.org/method/messages.getHistory ; https://core.telegram.org/method/channels.getMessages
- Message fields: https://core.telegram.org/constructor/message , https://core.telegram.org/constructor/messageReplies , https://core.telegram.org/constructor/messageReactions
- npm registry (`npm view`) for library versions, same day.
- Rechecked official machine-readable pages on 2026-12-05:
  - https://core.telegram.org/bots/api/formatting.md — overlapping entities must be fully nested; links cannot contain other links; code cannot overlap other entities.
  - https://core.telegram.org/bots/api/methods/sendmediagroup.md — 2–10 items, returns an array of sent messages; **no documented atomicity guarantee**.
  - https://core.telegram.org/bots/api/methods/sendphoto.md and https://core.telegram.org/bots/api/methods/sendvideo.md — photo dimensions/size, video size, caption entities.
  - https://core.telegram.org/method/messages.getHistory.md — user-only, descending dates, `offset_date` selects older messages.
  - https://core.telegram.org/constructor/channel.md — `broadcast` identifies channels, `left` means not a member, `id` is the canonical channel identity.
  - https://telegram.org/blog/export-and-more — Desktop supports individual-chat JSON exports; it does not specify the JSON schema.

## Publishing facts (Bot API)
- Text: 1-4096 chars after entity parsing. Caption (photo, video, album item): 0-1024 chars. Encoded as `text.length <= 4096` without media, `<= 1024` with media; counted in UTF-16 units (stricter than or equal to the docs; flagged conservative).
- Album (`sendMediaGroup`): 2-10 items; photos and videos may be mixed; one request (atomicity is not promised by the docs). The caption goes on the first item. Success must contain one distinct positive message id per submitted item; partial/malformed receipts are `unknown`, never retried.
- Photo: at most 10 MB, width+height at most 10000, ratio at most 20. Video: at most 50 MB on the cloud Bot API (a local Bot API server allows 2000 MB; not used). The docs say "MB"; encoded as decimal 10 000 000 and 50 000 000 bytes (conservative). Dimensions are not checked (not in `MediaItem`).
- Video: "MPEG4" per docs, so only `video/mp4`. Photo MIME: docs do not list; `image/jpeg`, `image/png` only (conservative).
- Entities (UTF-16 offsets, same as our spans): bold, italic, underline, strikethrough, spoiler, code, text_link all supported. Reject crossing spans, overlapping code spans and nested links before scheduling; bold around a link is valid.
- Error JSON: `{ok:false, error_code, description, parameters:{retry_after}}`. FAQ: bots should not exceed ~1 message/s per chat, 20/min to groups; a channel limit is not stated. We publish one request per post.
- No idempotency in the Bot API. Rules encoded: network error, timeout, unreadable body, 5xx (even with an apparent success body), invalid/missing/partial message ids => `unknown` (`SOCIAL_OUTCOME_UNKNOWN`); a clean JSON refusal with 4xx => `rejected`; 429 is also `rejected` with `SOCIAL_TELEGRAM_RATE_LIMITED`, and the connector never retries. HTTP redirects are refused rather than following credential-bearing requests.
- Health: `getMe` (token), `getChat` (type must be `channel`), `getChatMember(bot id)` => `administrator` with `can_post_messages`, or `creator`. Doc note: `can_post_messages` is "for channels only".
- Link to a post: `https://t.me/<username>/<id>` for public; `https://t.me/c/<id without -100>/<id>` for private (opens for members only).

## Reader: MTProto library choice
Candidates (npm, 2026-12-05): `telegram` (GramJS) 2.26.22, MIT, last published 2026-07-14, pure JS, `StringSession` (one string = one secret); `@mtcute/node` 0.32.8 (0.x, modern, pulls its own `better-sqlite3` ^12, conflicting with this repo's 13.0.3); `tdl` 8.1.0 (needs the native TDLib binary, heavy for a Docker/Linux build).
Decision: GramJS, pinned `telegram@2.26.22`, imported lazily and only inside `createGramJsReader` (reader.ts). The module talks to the interface `TelegramReader` (`check`, `fetchPage`, `close`), so it can be replaced without touching the connector. Risks: GramJS is community-maintained, its updates are infrequent; it carries optional native deps (`bufferutil`, `utf-8-validate`) that are not needed (install scripts are not approved; falls back to JS).
The GramJS adapter is now covered by mocked-library offline tests: identity/membership, counter and service-message mapping, pagination arguments, flood propagation, access-hash-cache fallback and disconnect on failed connection. These are not a live MTProto interoperability test; first live check remains necessary.

## Reader: rights, counters, flood
- Minimum rights: a normal member of the channel (public channels can be read by @username after joining; for a numeric id the account must have it in its dialogs). No admin rights. Before reading, the adapter requires `getMe` to return a non-bot, non-deleted user and the resolved entity to be a joined broadcast channel; numeric channel identity must match. It never calls any send/edit/join method; only `getMe`, `getEntity`, `getDialogs` (once, numeric ids with a missing local access-hash cache only) and `getMessages`. A numeric-channel flood/session error never triggers a dialog scan.
- Per-post counters on `Message` visible to any member: `views`, `forwards`, `reactions.results[].count` (sum), `replies.replies` when `replies.comments` (channel with a discussion group). Extended statistics (`stats.getMessageStats`, graphs) need admin rights and channel size; not used (spec assumption).
- Account followers: `readAccountStats()` uses the authenticated reader's resolved broadcast `Channel.participantsCount` (official `channel.participants_count`, optional flag 17; source https://core.telegram.org/constructor/channel.md, rechecked 2026-12-05). It performs no participant enumeration or administrator-only statistics call. A supplied nonnegative integer is returned with `takenAt`; absent/invalid counts fail explicitly with `SOCIAL_TELEGRAM_FOLLOWERS_UNAVAILABLE`, never a fabricated zero. Missing credentials/session/flood errors keep their existing fixed reasons. This separate optional operation is never called by post-statistics reads or health, so missing follower data does not disable post metrics.
- Flood: `FLOOD_WAIT_X` (X seconds) means wait X seconds. GramJS flood auto-sleep is disabled (`floodSleepThreshold: 0`); request/connection attempts are limited to one and reconnect disabled. The connector stores "no reads until now+X" per account and refuses further reads during the wait (health: `degraded`, `SOCIAL_TELEGRAM_READER_FLOOD_WAIT`). An in-process overlay preserves the block even if the injected persistent store fails. Reads: pages of 50, 2 s between pages through the **core scheduler**, at most 6 pages (300 messages, including service messages) per call, a new connection per call, closed even on a failed connection. Start at the requested upper date instead of scanning all newer history. If the bound is reached without proving completeness, fail with `SOCIAL_TELEGRAM_HISTORY_INCOMPLETE`; ask for a smaller period/export instead of returning silently truncated results.
- Ban/session errors mapped: `USER_DEACTIVATED(_BAN)`, `PHONE_NUMBER_BANNED` => banned; `AUTH_KEY_UNREGISTERED`, `SESSION_REVOKED`, `SESSION_EXPIRED`, `AUTH_KEY_*` => session lost; `CHANNEL_PRIVATE`, `CHANNEL_INVALID`, `USERNAME_NOT_OCCUPIED`, `PEER_ID_INVALID`, `USER_BANNED_IN_CHANNEL` => not a member. Others => `other`.
- Rules (obtaining_api_id): flooding or faking counts leads to a permanent ban; accounts using unofficial clients are observed. Hence a separate expendable account, rare small reads. One `api_id` per phone number.

## Desktop export (importExport)
Parsed from `result.json`: top-level `type` (`public_channel`/`private_channel` only), `id`, `messages[]` with `type: "message"`, `date_unixtime`, `text` (string or array of strings/`{type,text}`), `photo`, `file`, `media_type`, `duration_seconds`, `file_size`/`photo_file_size`. Telegram's official article confirms JSON export, not its schema: exact fields remain fixture assumptions pending a real export. Assumed: channel `id` is bare or has the `-100` prefix (both accepted). Match rule: export id must equal the channel id (numeric setting, or channel-typed `getChat` result for @username). Limit: 200 MB. Invalid/duplicate message ids, malformed message text or unparseable dates reject the whole import without replacing existing entries. `date_unixtime` is preferred; date-only fallback requires an explicit timezone (never the server's local timezone). Service messages are skipped. Exports feed history only, never invented counters. `ExportStore` defaults to memory; built-in module registration injects file storage. Missing bot credentials do not disable a configured reader or numeric-channel imports. With imported history but no reader, history is degraded/usable and statistics remain not configured.

## Scheduling and integration boundary
- `TelegramOptions.waitUntil(epochMs)` must use the core scheduler; legacy injected `sleep(ms)` remains for offline tests. Without either hook, multipage reads fail closed (`SOCIAL_TELEGRAM_READER_SCHEDULER_REQUIRED`).
- `TelegramOptions.deadline(timeoutMs)` returns `{ signal, cancel }`, armed/cancelled by the core scheduler. The Bot client cancels after success/failure, including response parsing. There is no `setTimeout`, `setInterval` or `AbortSignal.timeout` in this connector. Without the hook there is no connector-local HTTP timeout; production must inject it and retain the core's publishing outcome deadline.
- Reader health uses its own **10-second scheduler deadline**, including disconnect cleanup. A stuck reader marks only history/statistics unavailable (`SOCIAL_NETWORK_UNREACHABLE`), preserving successful Bot publishing probes. On expiry the connector attempts disconnect without waiting indefinitely; a connection that resolves late is closed again and cannot continue authentication. This bound requires the injected deadline hook.
- GramJS is a separate dependency and still uses internal socket/keepalive timers and a server-error backoff even with `requestRetries: 1` (verified in installed `telegram/client/users.js`, `telegram/client/updates.js`). A literal ban on **dependency transport timers** conflicts with this chosen library; removing these would require a replacement transport/library, not an unsafe runtime patch. Module workflow timing is scheduler-only.
- Persist flood/store data per account. The module's file stores are supplied by `../builtin.ts`, outside this connector. A corrupt flood file must not silently reset an active block; the in-process overlay helps only until restart.

## Open questions
1. Channel uses `account.options.channel`, retaining `<accountId>_channel` secret compatibility with setup. Username-only import needs Bot `getChat`; prefer a stable numeric channel setting if imports must work while bot credentials are absent/revoked.
2. The shared contract now has separate `AccountStats` and optional `readAccountStats()`. Telegram implements it; parent-owned storage/exports must treat its failure independently from post metrics.
3. Video thumbnails/dimensions are not sent; Telegram derives them (clients may show a generic crop). Check on the test channel.
4. Link preview for text with links is Telegram's default; not disabled.
5. Real-world flood behaviour of GramJS `getMessages` on a channel with few posts is untested.
6. Desktop exports do not have a verified album grouping field. Imports keep each exported message separately; live history groups by MTProto `groupedId`. Export coverage is unknown: `historyIsComplete()` is false initially, during a new history read, after any failed/truncated read or returned export fallback, and true only after a complete live read. It describes the latest history call on that connector instance; the caller must read it immediately after awaiting `readHistory` and must not cache incomplete results as full-period coverage. Imported data remains usable, just not evidence that the whole requested period was fetched.

## Onboarding (plain Ukrainian)
Публікація (бот):
1. У Telegram відкрийте @BotFather, надішліть /newbot, придумайте ім'я й username бота. BotFather покаже токен виду 123456:ABC… Нікому його не пересилайте в чат.
2. Відкрийте свій канал, Керування каналом, Адміністратори, Додати адміністратора, знайдіть бота за username. Залиште йому право «Публікація повідомлень» (решту можна вимкнути).
3. Вкажіть канал: @username для публічного каналу або числовий id виду -100… для приватного.
4. На комп'ютері запустіть команду підключення й вставте токен у запит терміналу (не в чат). Вона збереже його як ключ `<id облікового запису>_bot_token`.
5. Запустіть social_health: публікація має бути «ready».

Читання історії й статистики (запасний акаунт, не обов'язково):
1. Заведіть окремий акаунт Telegram на запасний номер (не ваш основний). Підпишіть його на канал. Прав адміністратора не давайте.
2. З цього акаунта зайдіть на https://my.telegram.org, «API development tools», створіть застосунок: отримаєте api_id і api_hash. Один номер має один api_id.
3. Запустіть команду підключення читача: вона попросить api_id, api_hash, номер, код із Telegram (і пароль, якщо ввімкнено двоетапну перевірку) і збереже рядок сесії як `<id>_reader_session`.
4. Не користуйтеся цим акаунтом у застосунку одночасно з модулем; якщо його заблокують, публікація не постраждає, а історію можна взяти з експорту.
Запасний варіант для історії: у Telegram Desktop відкрийте канал, Експорт історії чату, формат JSON, без медіа; потім скажіть агентові імпортувати файл result.json.

## What the setup CLI must do (not written here)
- Bot: prompt for the token (hidden input), call `getMe` to validate, store `<accountId>_bot_token`; ask for the channel, validate it with `getChat` + `getChatMember` and write it into the account settings (`options.channel`) once settings can carry it.
- Reader: prompt for api_id, api_hash; run the GramJS login flow (phone, code, optional 2FA password; hidden input), export `StringSession.save()`; store `<accountId>_reader_api_id`, `_reader_api_hash`, `_reader_session`; verify the account can resolve the channel (join it by invite only if the owner confirms); never print secrets; allow re-run to replace a lost session.
- Print the next step and run the same health check the module runs.
