# Social module

Densemble module `social`: one network-agnostic pipe to social networks (scheduling, preview,
health). Built only on the module SDK (`../core-api.js`); no personal data, account ids or credentials
live in the code. Spec 010.

Status: implemented with offline tests; live OAuth, real network posts, R2 and owner-export acceptance remain. Contains the shared model,
durable scheduling, preview, health, archive and statistics exports, export imports, the Telegram/Threads/Instagram/YouTube/TikTok/LinkedIn
connectors, Cloudflare R2 media storage, setup CLI and public API.

## Requirements

Built with Densemble (`npm ci`, `npm run build`). Setup OAuth tests (`tests/unit/social/setup`) also use the
local `openssl` executable to generate disposable test certificates; they do not authorize any real account.

## Use with Densemble

In `config.local.json`, then `make restart`:

```json
"modules": { "social": { "agents": ["<agent>"], "settings": { } } }
```

### Settings (`modules.social.settings`)

- `accounts[]`: `id`, `network`, `displayName`, `permittedAgents[]` (persona ids), `options` (network-specific, non-secret;
  Telegram reads `options.channel` first, then the stored secret `<id>_channel`; YouTube and TikTok:
  [YouTube and TikTok](../../../docs/features/short-video-publishing.md)). An account whose network has no
  connector is `not_configured`; the others are unaffected. The owner's own laptop
  session (`agentId` `owner-local`) can use every account.
- `mediaStore`: `{ kind, options }` for networks that fetch media by link; kind is looked up in the media store
  registry. Credentials never go into options.
- `health`: `checkIntervalMinutes` (default 360), `expiryWarningDays` (default 7).
- `timeZone`: IANA zone for times in notices to the owner (default `UTC`; set your own).

### Secrets

Keys live under `modules.social` in the root `secrets.local.json`, read through the core; a connector reads
`<accountId>_<name>` (for example `main_access_token`). Secrets must not appear in agent-visible
results, errors, logs or workspace exports. Token/session persistence stays in guarded private storage.

### Background work and optional dependencies

All timers go through the core scheduler: publishing, health checks, a daily token renewal per account
(Threads, Instagram, TikTok), and metrics snapshots at +1h/+1d/+7d for posts published on networks with live statistics. The module
declares `optionalRequires: ["analytics"]`: when that module provides `shorten(url, postId)` links are replaced
with tracked links; otherwise they go out unchanged and results carry the warning `links_not_tracked`.
Instagram (spec 017) publishes one photo, one video (as a Reel) or a carousel; no Stories.
Its photos must be JPEG, so the core converts PNG/WebP to JPEG in its own copy for networks that declare
`media.convertPhotos`. A post may carry `firstComment`, which the core publishes once, right after the post, on
networks that declare `firstComment` (Instagram now); other networks refuse it at the check, and `social_posts`
shows `comment.state`.
Built-in connectors and the R2 store are registered per start (`connectors/builtin.ts`) with persistent
state under the module data path.

### Setup and acceptance

Secrets are entered only on the owner's computer with `social-setup <telegram|threads|instagram|youtube|tiktok|linkedin> <accountId>` or
`social-setup r2` (never in chat); `social-setup status` shows what is present, `social_health` is the next step.
`social-setup` is `npm run social-setup -- <command>` from the Densemble folder (after `npm run build`).
The secrets file is `--secrets`, then `DENSEMBLE_SECRETS`, then `secretsPath` of `--config`.

The complete ability reference, network prerequisites, terminal commands and owner-run acceptance
checklist are in [INSTRUCTIONS.md](INSTRUCTIONS.md#setup).

```sh
npm run build
npm run social-setup -- status --config /absolute/path/to/config.local.json
```

`status` is offline and reveals only secret names/expiry; `social_health` makes live provider requests.
The owner runs interactive setup in a private terminal, never through an agent shell or chat.
Threads/Instagram/YouTube/TikTok/LinkedIn use browser OAuth, not pasted access tokens. Threads and Instagram require a locally mapped
hostname and browser-trusted HTTPS certificate (`--callback-host`, `--tls-cert`, `--tls-key`, fixed
`--port`); the callback still binds only to loopback. LinkedIn, YouTube
and TikTok use a plain loopback address.

Credential setup atomically merges `modules.social` into `secrets.local.json` with mode `0600`;
it rejects concurrent writes/symlinks and prints account/media settings for manual application.
The explicit owner-only `trust-export <accountId> --file <zip> --config <path>` command is the
exception: after interactive source attestation it atomically adds the ZIP's exact SHA-256 to
that LinkedIn account's `options.trustedExportSha256`. Profile names alone cannot distinguish
namesakes; import abilities cannot grant this trust. No setup command restarts services.
R2 setup/health performs a list/write/delete probe. A private bucket
with a one-day `social-temp/` lifecycle rule is the cleanup fallback; presigned URLs expire but
remain reusable until expiry/deletion, not strictly single-use.

Targeted offline validation: `npm test -- tests/unit/social/setup tests/unit/social/r2`.
Live acceptance is deliberately separate and must not be reported passed from fake-network tests.

## Layout

```text
model/          post, accounts, capabilities, reason codes (Ukrainian cause and fix)
connectors/     shared connector contract, registry, one folder per network, file upload
media/          MediaStore contract, R2 implementation and in-memory test store
core/           store (SQLite), state machine, scheduler glue, health, archive/statistics exports
preview/        standalone HTML preview renderer
setup/          `social-setup` CLI for OAuth, Telegram and media-store onboarding
abilities.ts, api.ts, index.ts
tests/unit/social/support/  fake clock and scheduler, fake and stub connectors, shared contract suites
```

## Adding a network

Implement `Connector`, pass `connectorContract(...)` in a test, and register a factory:
`networks.register("<network>", factory)`. Abilities and instructions do not change.

## Adding a media store

Implement `MediaStore`, pass `mediaStoreContract(...)`, register with `mediaStores.register("<kind>", factory)`.
