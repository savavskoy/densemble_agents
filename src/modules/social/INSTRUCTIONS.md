Social: one network-agnostic way to schedule posts on the owner's social accounts, preview them and
check the accounts' health. Nothing is published immediately: every post has a future time ("now"
means a minute ahead). The module never writes post text, never decides what or when to post and
holds no drafts. Account credentials are held by the module and are never shown to you; do not ask
the owner to paste a token into the chat.

Accounts are identified by `account` ids from `social_accounts`. You may use only accounts that list
you as permitted; others answer `SOCIAL_PERMISSION_DENIED`. Posts are identified by `id`.
Non-owner calls from a shared workspace are refused even for permitted agents. The owner's local
MCP session acts as `owner-local`, not as a persona.

Times are ISO 8601 with an explicit offset or `Z`, e.g. `2026-12-10T18:00:00+02:00`. A time without an
offset is rejected.

A post (`post` input) has:

- `title` (optional): only for networks whose `limits` have `title` (`{ maxChars }`; YouTube now), where it is
  required; other networks refuse it (`SOCIAL_TITLE_UNSUPPORTED`).
- `text`: plain text, may be empty when there is media.
- `formats`: `{ start, end, type }` with `type` one of `bold`, `italic`, `underline`, `strike`, `code`,
  `spoiler`. Offsets are UTF-16 code units of `text` (JavaScript string indices), `end` exclusive.
- `links`: `{ start, end, url }` over a part of the text; `url` must be `http` or `https`.
- `media`: ordered list of `{ kind: "photo" | "video", path, alt?, durationSeconds? }`. `path` is a file
  in your workspace (absolute or relative to it). The order is the order on the network.
- `firstComment` (optional): text the module publishes itself as the first comment, right after the post
  is out, on networks whose `limits` have `firstComment` (`{ maxChars }`; Instagram now). Other networks
  refuse it at the check (`SOCIAL_FIRST_COMMENT_UNSUPPORTED`); a blank comment counts as none. It is
  sent once: a comment whose answer never came is `unknown`, never sent again.

Text length is counted in Unicode code points. Which formats, links and media a network accepts is in
the `limits` of `social_accounts`; every preview and scheduling request is checked against them.

States of a post: `scheduled`, `publishing`, `published`, `handed_over` (the network has the video, but the
owner must finish publishing in its app: TikTok drafts; tell them, never schedule it again), `failed`, `outcome_unknown`, `missed`,
`cancelled`. The owner is told in Telegram when a post is scheduled and about every outcome; the agent
that scheduled it also gets a note in its chat.
Warnings: `social_schedule` and `social_preview` return `warnings`, a list of fixed lowercase codes. `links_not_tracked`
means the post has links but Densemble Analytics tracked links are unavailable (or one link could not be shortened),
so the links go out unchanged.
Failures return `{ ok: false, code, message }` with a Ukrainian cause and fix. Provider-specific errors
use fixed codes, never raw responses; unexpected failures may return `SOCIAL_CONNECTOR_ERROR`.

## social_accounts

### Purpose

Lists the accounts you may use with what each network supports.

### Inputs

None.

### Returns

`{ ok: true, accounts: [{ id, network, displayName, state, code?, limits?, unavailableCode? }] }`.
`state` is the last stored health state (`ready`, `degraded`, `unavailable`, `not_configured`) or
`not_checked` before the first health check. `limits` holds the network's capabilities: `text`
(`maxChars`, `formats`, `links`), `media` (item and type counts, allowed MIME types, size and duration
limits, whether temporary storage is needed, `convertPhotos` when the module converts some photo types
itself), `history` and `stats` sources, and `firstComment` when the network takes a first comment. `unavailableCode` appears
instead of `limits` when the network's connector cannot be built for this account.

### Limits

Read-only. Accounts you are not permitted to use are not listed. Makes no network calls.

### Errors

Only `SOCIAL_BAD_INPUT`.

## social_preview

### Purpose

Renders a post as it will look on an account's network into one self-contained HTML page and reports
everything that breaks the network's limits. It schedules and publishes nothing.

### Inputs

- `account` (required): account id.
- `post` (required): see above.
- `at` (optional): planned time, only shown on the page.

### Returns

`{ ok: true, path, valid, violations: [{ code, message, detail? }], limits, warnings }`. `path` is an `.html` file
under `social/previews/` in your workspace, with media copied next to it; it opens in a browser without a
server. `message` is Ukrainian (cause and fix). A post with violations still gets a preview that shows them.

### Limits

The page has no scripts or buttons. Agent media files must be inside the workspace; owner-local may
select files elsewhere. Keep the HTML and adjacent media copies together. Unavailable optional
analytics leaves original links intact and adds a warning.

### Errors

`SOCIAL_BAD_INPUT`, `SOCIAL_ACCOUNT_UNKNOWN`, `SOCIAL_PERMISSION_DENIED`, `SOCIAL_NETWORK_UNKNOWN`,
`SOCIAL_CREDENTIALS_MISSING` (account not connected), `SOCIAL_TIME_INVALID`, `SOCIAL_MEDIA_PATH_DENIED`,
`SOCIAL_MEDIA_COPY_FAILED`.

## social_schedule

### Purpose

Schedules a post on an account for a future time.

### Inputs

- `account` (required), `post` (required), `at` (required): ISO 8601 time with offset.

### Returns

`{ ok: true, post: { id, account, network, state, at, textStart, … }, duplicate, message, warnings }`. The module
takes its own copy of the text and media, so later changes in the workspace do not change what goes out.
Repeating an identical request (same account, content and time) creates nothing new: it returns the
existing post with `duplicate: true`. Scheduling and publishing send no notice. Only a problem (failed,
unknown outcome, missed, no answer in time) is reported, once, in the chat the post was scheduled from (to the
coordinator when that chat cannot take it); a post scheduled by another module is reported by that module.

### Limits

A post goes out within about a minute of its time. If Densemble was off at that time the post is not
published late: it becomes `missed` and the owner is told. A post whose sending was interrupted or
whose answer never came becomes `outcome_unknown` and is never sent again automatically; ask the owner to
check the network.
Scheduling refuses unavailable/not-configured publishing health. URL-fetched media also requires a
successful temporary-store check; text does not need that store. An accepted schedule is not proof
of publication: inspect its later state.

### Errors

`SOCIAL_BAD_INPUT`, `SOCIAL_ACCOUNT_UNKNOWN`, `SOCIAL_PERMISSION_DENIED`, `SOCIAL_NETWORK_UNKNOWN`,
`SOCIAL_CREDENTIALS_MISSING`, `SOCIAL_TIME_INVALID` (not ISO with offset, or not in the future),
`SOCIAL_POST_INVALID` (the message lists violation codes such as `SOCIAL_TEXT_TOO_LONG`,
`SOCIAL_MEDIA_TOO_MANY`, `SOCIAL_FORMAT_UNSUPPORTED`), `SOCIAL_MEDIA_PATH_DENIED`,
`SOCIAL_MEDIA_COPY_FAILED`, `SOCIAL_STORAGE_FAILED`, the account's publishing health code, or a
`SOCIAL_MEDIA_STORE_*` code for media-storage validation.
When the post goes out later it may still end as `failed` with a code such as `SOCIAL_MEDIA_STORE_MISSING`
or `SOCIAL_PUBLISH_REJECTED`.

## social_reschedule

### Purpose

Moves a `scheduled` or `missed` post to a new future time (this is also how a missed post is published
"now": a minute ahead).

### Inputs

- `id` (required), `at` (required).

### Returns

`{ ok: true, post }` with state `scheduled`. No notice is sent.

### Limits

Only `scheduled` and `missed` posts. A post that is publishing, published, failed, `outcome_unknown` or
cancelled cannot be moved; schedule a new post instead.

### Errors

`SOCIAL_BAD_INPUT`, `SOCIAL_POST_NOT_FOUND`, `SOCIAL_PERMISSION_DENIED`, `SOCIAL_TIME_INVALID`,
`SOCIAL_POST_NOT_CHANGEABLE`, `SOCIAL_POST_DUPLICATE` (an identical post already exists at that time).

## social_cancel

### Purpose

Cancels a `scheduled` or `missed` post (drops it). Its media copy is removed.

### Inputs

- `id` (required).

### Returns

`{ ok: true, post }` with state `cancelled`.

### Limits

Only `scheduled` and `missed` posts; a post already publishing or published cannot be cancelled here.

### Errors

`SOCIAL_BAD_INPUT`, `SOCIAL_POST_NOT_FOUND`, `SOCIAL_PERMISSION_DENIED`, `SOCIAL_POST_NOT_CHANGEABLE`.

## social_posts

### Purpose

Lists posts and their outcomes, or reads one post.

### Inputs

- `id` (optional): returns that post in full (text, formats, links, media description, attempts).
- `account`, `state` (optional filters), `limit` (optional, 1–200, default 50).

### Returns

`{ ok: true, posts: [{ id, account, network, state, at, textStart, mediaCount, url, code, cause?, fix?,
scheduledBy, comment }] }`, newest planned time first. `url` is the link on the network once published; `code`,
`cause` and `fix` (Ukrainian) explain `failed`, `outcome_unknown` and `missed`. `comment` is `null` for a post
without a first comment, else `{ state, code }`: `sending`, `added`, `failed` (with its code) or `unknown`
(the answer never came; check under the post by hand). A failed or unknown comment never changes the post's
own state.

### Limits

Read-only. Only posts the module scheduled, only of accounts you may use. Posts are not read from the
networks.

### Errors

`SOCIAL_BAD_INPUT`, `SOCIAL_POST_NOT_FOUND`, `SOCIAL_ACCOUNT_UNKNOWN`, `SOCIAL_PERMISSION_DENIED`.

## social_health

### Purpose

Runs a live health check of accounts and reports what works.

### Inputs

- `account` (optional): one account; default all accounts you may use.

### Returns

`{ ok: true, accounts: [{ id, network, displayName, state, expiresAt?, capabilities: [{ capability, state,
code, cause?, fix? }] }], notConfigured: [{ network, setup }] }`. `state` is `ready`, `degraded`,
`unavailable` or `not_configured`; `capability` is `publishing`, `history` or `statistics` (only those the
network declares). `cause` and `fix` are Ukrainian text for the fixed `code`; give them to the owner as
written. `notConfigured` lists supported networks no account uses. A degraded `publishing` can mean a
missing dependency (temporary media storage) or access that expires soon (`SOCIAL_CREDENTIALS_EXPIRING`,
`expiresAt` in epoch ms).

### Limits

Each account is checked on its own: a failing account never changes another's result. The module also
checks accounts periodically on its own and tells the owner once about each new problem. Connecting or
renewing an account is done by the owner with the setup command on his computer; never ask for or show
credentials.
This calls providers, unlike the offline setup `status`. R2 health lists objects, writes a one-byte
probe and deletes it; periodic checks can also run this probe.

### Errors

`SOCIAL_BAD_INPUT`, `SOCIAL_ACCOUNT_UNKNOWN`, `SOCIAL_PERMISSION_DENIED`.

## social_export_history

### Purpose

Exports the posts published on an account during a period to JSON and Markdown files in the caller's workspace. The
files contain post text, date, link and media descriptions; media files are never downloaded. Network-backed periods
already archived by the module are reused unless `refresh` is true.

### Inputs

- `account` (required): account id.
- `from`, `to` (required): ISO 8601 timestamps with an explicit UTC offset or `Z`; the period must be positive and no
  longer than ten years.
- `refresh` (optional): ask the network/reader again even when the period is already archived.

### Returns

`{ ok: true, path, markdownPath, count, source, fromArchive, notes }`; both paths are in `social/exports/` under the
workspace. `source` is `network`, `reader-account` or `export-file`. Known tracked links include their
destinations. Narrow the period when the Telegram reader's 300-post safety cap is reached; it fails
explicitly rather than silently returning a partial archive.

### Limits

A network or reader account is contacted only for uncovered periods (unless `refresh` is true). LinkedIn history must
first be imported from the owner's manual data archive. Telegram history can come from its expendable reader or a
Telegram Desktop JSON export. Imported data is validated against the configured account.

### Errors

`SOCIAL_BAD_INPUT`, `SOCIAL_ACCOUNT_UNKNOWN`, `SOCIAL_PERMISSION_DENIED`, `SOCIAL_PERIOD_INVALID`,
`SOCIAL_CAPABILITY_UNSUPPORTED`, `SOCIAL_NETWORK_UNREACHABLE`, `SOCIAL_HISTORY_NO_DATA`,
`SOCIAL_EXPORT_PATH_DENIED`, `SOCIAL_EXPORT_WRITE_FAILED`, plus connector access/reader/pagination codes.

## social_import_export

### Purpose

Imports an export the owner downloaded by hand, validating its network/account before storing parsed history or
statistics. Use this for LinkedIn history and analytics, or as the fallback for Telegram history.

### Inputs

- `account` (required): configured account id.
- `file` (required): path to the export file inside the workspace. Do not ask the owner to send secrets or tokens.

### Returns

`{ ok: true, imported }`, where `imported` is the number of records accepted. The import is retained in module-private
storage and used by later history/statistics exports.

### Limits

LinkedIn requires an owner-attested ZIP SHA-256 in `account.options.trustedExportSha256` **and**
the matching profile name (`Shares.csv` and `Profile.csv`). Names alone cannot distinguish namesakes.
Every ZIP import needs its exact bytes trusted via the local `trust-export` command below; this ability
never grants trust. Previously imported rows without trusted provenance must be reimported.
Standalone Shares CSV and analytics XLSX require every imported post ID to match known history.
Real LinkedIn file layouts still need owner acceptance; not every spreadsheet format is supported.
Telegram Desktop exports must be JSON (`result.json`) without media files. An unsupported,
malformed or mismatched export is rejected and existing imported data is kept. The owner-local MCP session may name
any local file; agent calls are restricted to workspace files.

### Errors

`SOCIAL_BAD_INPUT`, `SOCIAL_ACCOUNT_UNKNOWN`, `SOCIAL_PERMISSION_DENIED`, `SOCIAL_CAPABILITY_UNSUPPORTED`,
`SOCIAL_IMPORT_PATH_DENIED`, `SOCIAL_IMPORT_FAILED`, `LINKEDIN_EXPORT_UNTRUSTED` (owner must attest
the exact archive locally), `LINKEDIN_OPTIONS_INVALID`, and connector format/account-mismatch codes.

## social_export_stats

### Purpose

Exports current per-post figures for an account and period, the account's follower count when provided by the network,
and scheduled +1-hour, +1-day and +7-day snapshots for posts published through this module.

### Inputs

- `account` (required): account id.
- `from`, `to` (required): ISO 8601 timestamps with an explicit UTC offset or `Z`; the period must be positive and no
  longer than ten years.

### Returns

`{ ok: true, path, markdownPath, count, followers, notes }`; JSON and Markdown files are written under
`social/exports/`. Each post lists figures and their capture time, snapshots, and notes for missing figures or
snapshots. LinkedIn figures are labelled with the export date. Known tracked links include destinations.
`followers` is `{ count, takenAt }` or `null` when unavailable.

### Limits

Threads and Instagram figures come from their APIs (Instagram's may lag up to 48 hours). Telegram figures come from the separate reader account and may be limited to
per-post views, forwards, reactions and comments. LinkedIn history/figures come only from owner-provided exports; the
module never automates LinkedIn in a browser. A network without statistics returns a reason, never zero-filled data.
Automatic snapshots are only for Telegram/Threads/Instagram/YouTube/TikTok posts this module published, not LinkedIn imports.

### Errors

`SOCIAL_BAD_INPUT`, `SOCIAL_ACCOUNT_UNKNOWN`, `SOCIAL_PERMISSION_DENIED`, `SOCIAL_PERIOD_INVALID`,
`SOCIAL_CAPABILITY_UNSUPPORTED`, `SOCIAL_NETWORK_UNREACHABLE`, `SOCIAL_STATS_NO_DATA`,
`SOCIAL_EXPORT_PATH_DENIED`, `SOCIAL_EXPORT_WRITE_FAILED`.

## Setup

Commands: `social-setup <network> <accountId>` for `telegram`, `threads`, `instagram`, `youtube`, `tiktok`, `linkedin`, and `social-setup r2`
(from the Densemble folder `npm run social-setup -- ...` runs it). `social-setup status` shows which
secrets are present or missing; `social_health` is the next step after every command. Secrets are entered
only on the owner's computer in that command, never in chat: agents never ask for, accept or repeat a
secret, and if one is pasted into the chat they say so, treat it as exposed and point to the command.
The secrets file is found by `--secrets`, then `DENSEMBLE_SECRETS`, then `secretsPath` from `--config`.
Meta and LinkedIn accept only an exactly registered redirect address; the command listens on loopback
(`http://127.0.0.1:<port>/callback`), so give a fixed `--port <n>` and register that exact address in the app.
The module renews Threads, Instagram and TikTok access itself (a daily job; the owner is told once if renewal fails); LinkedIn
cannot renew, so re-run the command before the roughly 60-day expiry; re-run the Telegram command to replace
a lost reader session.

Agents guide; the owner runs commands in a private terminal. Never collect credentials in chat,
command-line arguments, agent tool calls, logs or screenshots. Threads/Instagram/LinkedIn **access tokens are
never pasted**: setup opens the owner's browser and exchanges the authorization code itself.
Application secrets, Telegram credentials and R2 keys use hidden terminal prompts.

### Common steps

1. In the Densemble folder run `npm ci` and `npm run build`.
2. The owner enables the module (`modules.social` in the host configuration) and adds account
   settings (`id`, `network`, `displayName`, `permittedAgents`).
   IDs start with a lowercase letter, use lowercase letters/digits/hyphens and have max 32 chars.
3. Run `npm run social-setup -- status --config /absolute/path/to/config.local.json`.
   Commands below use the same `--config` suffix. Its `secretsPath` is resolved relative to the
   config file. Alternatives: `--secrets /absolute/path/to/secrets.local.json` or
   `DENSEMBLE_SECRETS`; precedence is flag, environment, config. `--config` still supplies account
   metadata with a secrets override.
4. `status` is offline: key **names**, missing steps and expiry, not credential validity.
   `social_health` is the live follow-up after the host reloads secrets/settings through its normal
   lifecycle. Setup does not restart the host.

Credential setup writes only `modules.social` secrets and prints settings to apply manually.
**Only the explicit `trust-export` command below edits host configuration**, adding an owner-approved
export hash to the selected account. Writes use a private `0600` same-directory file and atomic rename, preserving
other modules. Concurrent setup writes fail closed using a `.lock`; after a crash, verify no setup
is active before removing a stale lock manually. Symlink secrets files are rejected. Keep the
secrets file git-ignored; never commit it. An interrupted Telegram reader onboarding does not
partially save bot credentials.

### Telegram

1. Create a bot with `@BotFather`. Make it an administrator of the target **channel**, with posting
   rights. Use a private test channel for first acceptance.
2. Run `npm run social-setup -- telegram <accountId> --config /absolute/path/to/config.local.json`.
   Enter the bot token privately and channel `@username` or numeric `-100…` ID. Setup checks
   `getMe`, channel type and bot posting rights before saving.
3. For history/statistics, opt into reader setup: a separate expendable account joined to the
   channel, not the owner's main account. Obtain its `api_id`/`api_hash` at
   `https://my.telegram.org` → API development tools. Phone, login code and 2FA password belong
   only in hidden terminal prompts. The saved MTProto session is secret; the reader never
   publishes. Do not simultaneously reuse that session elsewhere.
4. Reader problems degrade reading, not bot publishing. Re-run setup to replace a lost session.
   Fallback: Telegram Desktop → channel menu → Export chat history → machine-readable JSON;
   put `result.json` in the workspace and call `social_import_export`.
5. Run `social_health`. Fix bot rights in Channel management → Administrators. Fix reader
   membership/session separately or use imports. Missing statistics are unavailable, not zeros.

### Threads

1. Create/configure the Threads use case in the Meta developer dashboard. Use the **Threads App ID**
   and **Threads App secret**, not another product's credentials. In development mode add the
   owner's Threads account as tester and accept the invitation.
2. Prepare a local HTTPS callback: Meta's official sample does not support `localhost` redirects.
   Map a local name (e.g. `threads.local`) to `127.0.0.1` in the owner's hosts/DNS settings.
   Provision a PEM certificate and matching PEM private key for that name, trusted by the owner's
   browser (e.g. with an owner-managed local CA such as mkcert). Keep the key private, outside
   the agent workspace. Do not bypass certificate warnings or expose a public tunnel.
3. Choose a fixed free port, e.g. `8443`. Register exactly
   `https://threads.local:8443/callback` in the app's valid OAuth redirect URLs, matching path,
   port and trailing slash. Run:

   ```sh
   npm run social-setup -- threads <accountId> --config /absolute/path/to/config.local.json \
     --port 8443 --callback-host threads.local \
     --tls-cert /private/path/cert.pem --tls-key /private/path/key.pem
   ```

4. Enter application credentials, sign into the intended profile and approve `threads_basic`,
   `threads_content_publish`, `threads_manage_insights` in the browser. No token copy/paste.
   The receiver binds **only `127.0.0.1`**, checks Host, path and one-use state, and closes after
   completion/timeout. Default wait is 300 seconds (`--timeout` overrides it).
5. Setup exchanges short → long-lived access and verifies `/me` with the long-lived token before
   saving exact user ID and epoch-ms issuance/expiry. A re-run cannot silently replace an account
   with another profile; use the intended login or a distinct account ID.
6. Configure R2 below before using media; text does not need it. Run `social_health`. Missing scopes
   require repeating consent. The module renews eligible long-lived access before expiry; after
   expiry/revocation repeat setup. Preserve the local certificate/host setup for future logins.

Sources: [Meta OAuth](https://developers.facebook.com/documentation/threads/get-started/get-access-tokens-and-permissions/),
[Meta's official local HTTPS sample](https://github.com/fbsamples/threads_api#local-development).

### Instagram

Feed posts of a **professional** (business or creator) account, through "Instagram API with Instagram
Login": no Facebook Page is needed. A post is one photo, one video (published as a **Reel**, also shown in
the feed) or a carousel of 2–20 photos and videos. Stories are not supported.

1. In the Meta developer dashboard create an app and add the **Instagram API with Instagram Login**
   product (Instagram → API setup with Instagram business login). Use its **Instagram App ID** and
   **Instagram App secret**, not the Facebook app's. In App roles → Roles add the owner's Instagram
   account as **Instagram tester** and accept the invitation in Instagram (Settings → Apps and
   websites → Tester invites). Without app review only tester accounts can log in.
2. The account must be professional: in the Instagram app, Settings → Account type and tools →
   Switch to professional account. Setup and `social_health` refuse a personal account
   (`SOCIAL_INSTAGRAM_NOT_PROFESSIONAL`) and nothing is saved.
3. Prepare the same local HTTPS callback as for Threads (step 2 there; a separate name such as
   `instagram.local` or the same alias both work). Register exactly
   `https://instagram.local:8443/callback` under Business login settings → OAuth redirect URIs. Run:

   ```sh
   npm run social-setup -- instagram <accountId> --config /absolute/path/to/config.local.json \
     --port 8443 --callback-host instagram.local \
     --tls-cert /private/path/cert.pem --tls-key /private/path/key.pem
   ```

4. Enter the application credentials, sign into the intended account and approve
   `instagram_business_basic`, `instagram_business_content_publish`,
   `instagram_business_manage_comments` and `instagram_business_manage_insights`. Setup exchanges the
   code for a short-lived token, then a 60-day token, and checks `/me` (`user_id`, `username`,
   `account_type`) before saving the same secrets as Threads plus the non-secret `account_type`.
   A re-run cannot silently switch to another account.
5. Configure R2 below: Instagram fetches every photo and video by link. Run `social_health`.
   The module renews the token about 20 days before its 60-day expiry (only once it is at least
   24 hours old); after expiry or revocation repeat setup.

Limits (Meta's docs, 2026-12; checked again on the first live account):

- caption up to 2200 characters, 30 hashtags and 20 mentions; plain text, formatting is dropped;
  **links are not clickable** in a caption (they go out as plain text; put a link in the first
  comment or the profile instead);
- photos: JPEG up to 8 MB, aspect ratio from 4:5 to 1.91:1. **PNG and WebP are converted to JPEG**
  (sRGB, quality 90) in the module's own copy at scheduling; the preview says so. A photo outside the
  aspect ratio is refused (`SOCIAL_INSTAGRAM_ASPECT_RATIO`), never cropped. A carousel is cropped by
  Instagram to its first item's aspect ratio;
- a Reel: MP4/MOV (H.264 or HEVC, AAC), 3 seconds to 15 minutes, up to 300 MB, 9:16 recommended;
- videos in a carousel: MP4/MOV, 3–60 seconds, up to 300 MB (not yet confirmed by the docs); the
  module does not read video dimensions, so Instagram may still refuse one with a cause;
- alt text up to 1000 characters (photos only);
- 50 published posts per 24 hours (`SOCIAL_INSTAGRAM_RATE_LIMITED`, checked before publishing);
- the first comment: up to 2200 characters, added right after the post (`comment` in `social_posts`).
  Turned-off comments or a missing comments permission give `failed`; the post stays published.

History is read from the network (`id`, type, link, time, caption). Under Instagram Login a caption
may be absent: such an entry has empty `text`, which does not mean the post had no caption. Statistics
are per-post `views`, `reach`, `likes`, `comments`, `saved`, `shares`, `total_interactions` (a metric
Instagram does not give for a media type is left out), and `followers_count` when Instagram returns it.

Sources: [Instagram API with Instagram Login](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login),
[Content publishing](https://developers.facebook.com/docs/instagram-platform/content-publishing),
[Business Login](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login/business-login).

### YouTube

Uploads a video to the owner's channel, without YouTube Studio: a **Short or an ordinary video**. YouTube
itself shows a vertical or square video of up to 3 minutes as a Short; there is no switch for it.

1. In [Google Cloud](https://console.cloud.google.com) create a project and enable **YouTube Data API v3**.
2. In Google Auth Platform set up the app (audience External), then press **Publish app** in Audience. An
   app left in Testing loses access every 7 days. Google may show "unverified app" at login; for the
   owner's own app choose Advanced → continue.
3. Clients → Create client → type **Desktop app**. No return address has to be registered. Run:

   ```sh
   npm run social-setup -- youtube <accountId> --config /absolute/path/to/config.local.json
   ```

4. Enter Client ID and secret privately, log in, **choose the right channel** and allow both permissions
   (`youtube.upload`, `youtube.readonly`). Then add the account and run `social_health`:

   ```json
   { "id": "yt-main", "network": "youtube", "displayName": "YouTube", "permittedAgents": ["<agent>"],
     "options": { "privacy": "public" } }
   ```

`options`: `privacy` (`public` by default, `unlisted`, `private`), `madeForKids` (the owner's own
declaration; without it the channel's setting applies), `categoryId` (YouTube's number, e.g. `28`).

Limits: `title` required, up to 100 characters; `text` is the description, up to 5000; neither may contain
`<` or `>`; exactly one video (MP4, MOV, M4V, WebM). 100 uploads a day per Google project, and the
channel's own limit (`SOCIAL_YOUTUBE_UPLOAD_LIMIT`). The upload **starts** at the scheduled time, so a large
video is out later than that. An interrupted upload continues from where it stopped, for up to 2 hours.
Not supported: a custom thumbnail, tags, playlists, end screens, editing an uploaded video, and an
automatic first comment. Chapters work as times in the description.

History has title and description; statistics are `views`, `likes`, `comments` and the subscriber count.

Sources: [videos.insert](https://developers.google.com/youtube/v3/docs/videos/insert),
[resumable upload](https://developers.google.com/youtube/v3/guides/using_resumable_upload_protocol),
[OAuth for desktop apps](https://developers.google.com/youtube/v3/guides/auth/installed-apps).

### TikTok

Two ways, chosen by `options.mode`:

- **`draft`** (default): the video arrives in the TikTok app's Inbox, and the owner pastes the caption and
  publishes there. TikTok does not take the caption with a draft, so the post ends `handed_over` and the
  notice carries the caption. At most 5 unfinished drafts in 24 hours.
- **`direct`**: the video is published with its caption at once. **Until TikTok audits the developer app,
  this works only for a private account and only as `SELF_ONLY`** (`SOCIAL_TIKTOK_UNAUDITED`), and TikTok says
  the interface is not meant for internal upload tools, so a personal app may not pass.

1. At [developers.tiktok.com](https://developers.tiktok.com) create an app with **Login Kit** (Desktop) and
   **Content Posting API** (Direct Post only for `direct`). Scopes: `user.info.basic`, `user.info.stats`,
   `video.list`, `video.upload`, and `video.publish` for `direct`. An app not approved yet works in its
   Sandbox for accounts added there as target users.
2. Register the Desktop redirect address `http://127.0.0.1:*/callback` and run:

   ```sh
   npm run social-setup -- tiktok <accountId> --config /absolute/path/to/config.local.json
   ```

3. Enter Client key and secret privately, answer whether direct posting is wanted, log in and allow
   everything. Then add the account and run `social_health`:

   ```json
   { "id": "tt-main", "network": "tiktok", "displayName": "TikTok", "permittedAgents": ["<agent>"],
     "options": { "mode": "draft" } }
   ```

For `direct`, `privacy` is required and has no default, by TikTok's rules: `PUBLIC_TO_EVERYONE`,
`MUTUAL_FOLLOW_FRIENDS`, `FOLLOWER_OF_CREATOR` or `SELF_ONLY`. Optional: `disableComment`, `disableDuet`,
`disableStitch`. Posts are not marked as advertising; publish paid content in the app.

Limits: one video (MP4, MOV, WebM) up to 10 minutes (less for some accounts) and 4 GB; caption up to 2200
characters, an emoji counting as two. The module renews access itself; TikTok replaces the access key at
each renewal, so never run two instances with one TikTok connection. History and statistics (`views`,
`likes`, `comments`, `shares`, followers) cover public videos only.

Sources: [Content Posting API](https://developers.tiktok.com/doc/content-posting-api-get-started),
[sharing guidelines](https://developers.tiktok.com/doc/content-sharing-guidelines),
[Login Kit for Desktop](https://developers.tiktok.com/doc/login-kit-desktop).

### LinkedIn personal profile

1. Create an app at `https://www.linkedin.com/developers/apps`. Associate/verify the required Company
   Page; it owns the developer app, **posts still go to the personal profile**, not the Page.
2. Enable **Share on LinkedIn** and **Sign In with LinkedIn using OpenID Connect**.
   Required scopes: `openid profile w_member_social`.
3. Auth → Authorized redirect URLs: register exactly `http://127.0.0.1:8765/callback` and run:

   ```sh
   npm run social-setup -- linkedin <accountId> --config /absolute/path/to/config.local.json --port 8765
   ```

   If app policy requires HTTPS, use the same alias/certificate flags as Threads and register
   that exact HTTPS URI instead. The port must be free.
4. Enter Client ID/secret privately, then sign in and approve in the browser. Setup obtains
   `/v2/userinfo` identity and stores `person_id`, access token, expiry and app credentials. Copy
   the printed **non-secret** `displayName` into account settings: imports require the exact
   normalized first/last name in `Profile.csv`. Account switching on renewal is refused.
5. Run `social_health`. Standard self-service tokens last about 60 days; this connector has no
   automatic refresh. Re-run browser setup before expiry; warnings start at least 7 days before.
   Missing expiry is degraded health, not an assurance of validity.
6. History: Settings & Privacy → Data privacy → Get a copy of your data; request the archive with
   profile and shares, download its ZIP manually, attest that exact ZIP as below, then import it.
   Statistics: profile Analytics →
   Posts → Export, download XLSX and import **after** matching history. Every standalone CSV/XLSX
   post ID must already be known. Offline imports/history/stats remain usable without publishing
   credentials. No browser automation, scraping, history API or automatic historical snapshots.

Source: [LinkedIn authorization flow](https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow).

### Trust a LinkedIn export ZIP (owner only)

LinkedIn's `Profile.csv` gives a name, not a verifiable account ID. Two people may share that name.
An archive cannot authenticate its own origin; a profile-name match is therefore insufficient.
The owner must personally confirm the download's source in a local terminal. The hash pins the exact
bytes to the chosen account; it is **attestation**, not independent proof from LinkedIn.

1. Sign into the intended LinkedIn profile yourself and download the archive as above. Keep the
   original ZIP unchanged. Select an existing LinkedIn account ID from your configuration.
2. In your own interactive terminal run:

   ```sh
   npm run social-setup -- trust-export <accountId> --file /absolute/path/to/linkedin-export.zip \
     --config /absolute/path/to/config.local.json
   ```

3. Check the displayed account ID, display name, file path and SHA-256. If you personally downloaded
   that ZIP from **that account**, type the exact account ID at the confirmation prompt. Enter,
   `yes`, another ID or Ctrl-C does not authorize a write. There is deliberately no `--yes` mode;
   piped/non-terminal execution is refused. Agents must not run this command or edit trust hashes
   on the owner's behalf, nor request tokens or the confirmation through chat.
4. The command streams SHA-256, checks the file again after confirmation, and atomically saves a
   lowercase 64-hex digest in only that account's `options.trustedExportSha256` list. It preserves
   unrelated configuration and uses the same exclusive `.lock`/private atomic-save machinery as
   credential setup. A changed file/config, another writer, unknown/wrong-network account,
   symlink/non-ZIP file or invalid trust list fails without adding trust.
5. After the host reloads its configuration normally, call `social_import_export` on the **same
   unchanged ZIP**. The connector still validates ZIP structure and exact profile name; attestation
   does not bypass those checks. Each new/repacked ZIP needs its own attestation. CSV/XLSX imports
   remain anchored to posts from trusted archives.

Limits: ZIP up to 2 GiB (streamed, not loaded into memory), local config up to 1 MiB, at most
1000 unique trusted hashes per account. ZIP64/encrypted/unsupported layouts can still fail import.
To revoke an attestation, the owner removes that hash from the account's options and reloads the
configuration; rows with revoked/unattested provenance are no longer exposed as trusted history.
No secrets are read or written by `trust-export`, and it performs no network request or service restart.

### Temporary media: Cloudflare R2

1. Enable R2 and create a private bucket. Do not enable r2.dev/custom public domains; network
   fetches use signed S3 API URLs.
2. Bucket → Settings → Object Lifecycle Rules → Add rule: prefix `social-temp/`, delete after
   **one day**. This orphan-cleanup fallback typically deletes within 24 hours after lifecycle
   expiry, not immediately or within a guaranteed maximum.
3. R2 Overview → Account Details → Manage API Tokens → Create Account API token. Select
   **Object Read & Write**, scoped only to this bucket. Keep Access Key ID and Secret Access Key
   (shown once) private. Use the account endpoint, including `.eu.`, `.us.` or `.fedramp.` if that
   bucket uses a jurisdiction.
4. Run `npm run social-setup -- r2 --config /absolute/path/to/config.local.json`. Enter endpoint, bucket
   and hidden keys. Setup tests list, one-byte write, delete; it publishes no post. Failure shows
   fixed cause/fix. Saving unverified keys requires consent and still exits unsuccessful.
   Apply printed `mediaStore` settings manually; only keys are saved automatically.
5. Object Read & Write cannot verify/change lifecycle rules: confirm step 2 yourself.
   Run `social_health` after host configuration/secrets reload.

`MediaStore` is pluggable; `cloudflare-r2` is the first implementation. It streams single-part files
up to 5 GiB, signs a GET URL with TTL 1 second–7 days, and uses an unguessable object key.
**Presigned URLs are bearer URLs reusable until expiry, not strictly single-use.** Networks may fetch
media repeatedly. Normal completion/failure removes objects; uncertain uploads attempt cleanup,
and lifecycle deletion is the fallback if cleanup cannot reach R2. HTTP `Expires` metadata does
not delete objects. Never expose signed URLs or keys in agent output.

Official storage evidence and limitations: `src/modules/social/media/r2/RESEARCH.md`.

## Owner-run acceptance (not executed automatically)

This checklist is **not a claim of passed live tests**. Setup makes network requests and writes
secrets; run it only with the owner present. Do not execute it through an agent shell, collect
terminal input in chat, restart a live service, or publish without permission.

1. Build/run the offline suite. Follow setup, then offline `status` and live `social_health`.
2. In an authorized agent or owner-local MCP session call `social_accounts` and `social_health`
   with `{}`; verify account/capability causes and fixes without secrets.
3. Call `social_preview` with `{"account":"<id>","post":{"text":"Owner-approved test","media":[]}}`.
   Open the returned file; verify no action was scheduled.
4. Call `social_schedule` with that account/post and an explicit ISO `at` about a minute ahead.
   Repeat exactly once: expect the same ID and `duplicate: true`. Inspect with `social_posts`
   using `{"id":"<returned-id>"}`; verify one real post, notices and its actual URL.
5. On the Telegram **test channel**, repeat with photo/video/album; Threads/Instagram/LinkedIn tests are real
   public posts requiring approval. On Instagram also check a PNG photo, a carousel with a video and a
   first comment. Test future scheduling across an owner-planned restart,
   missed-run handling, cancellation and rescheduling. The module cannot delete public posts.
6. Verify R2 fetch/expiry/deletion and failure isolation: broken storage must not block text or
   another network. Check output and workspace files for secret leakage.
7. Attest each LinkedIn ZIP locally before importing actual owner exports; call
   `social_export_history` / `social_export_stats` with `account`,
   `from`, `to`; compare counts/figures to the network. Validate +1h/+1d/+7d snapshots after those
   times actually elapse. Repeat without any workspace posting skill.
