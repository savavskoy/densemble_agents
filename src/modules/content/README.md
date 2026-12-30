# Content module

Densemble module `content`: a board from ideas to scheduled posts, in spaces, for the instance's
own agents and people (spec 012, first slice). Built only on the module SDK (`../core-api.js`); no
personal data, account ids or credentials live in the code.

Status: first slice for a board on the owner's own computer — local sign-in by a keyed link, simple and
team spaces, fixed columns, versions, approvals, materials and checklists, a chat with the agent in each post and one about the
whole board per person (their own conversations through the core's module conversations, not Telegram), scheduling through `social` or by hand, daily backup and export. Data lives in Postgres: embedded
(PGlite) by default, or a Postgres server. Not yet: Google sign-in and members signing in on a server
board, deployment on the team's server (with Gilfoyle), agents of other instances.

## Requirements

Built with Densemble; nothing else to install: the embedded Postgres runs inside the module. The post
chat uses the core's module conversations (`ctx.agents.converse`, core spec 005 FR-027–FR-031).

## Use with Densemble

In `config.local.json`, then `make restart`:

```json
"modules": {
  "content": {
    "agents": ["<agent>"],
    "settings": { "owner": { "email": "<owner email>" }, "timeZone": "Europe/Kyiv" }
  }
}
```

`social` is optional: with it, posts for accounts on its networks are checked, previewed and published
through it; without it every post is published by hand.

`reels` is optional too (spec 018, vertical videos): with it, video materials are probed (size, length) and
the post's agent edits variants from the materials (`content_video_edit`), rendered by `reels` on this
instance; without it a finished vertical video is uploaded by hand. A vertical video goes out through
`social` on the networks whose accounts (same id and network) are there, otherwise by hand
([details](../../../docs/features/short-video-publishing.md)).

### Settings (`modules.content.settings`)

- `web.host` / `web.port`: where the board is served, default `127.0.0.1:4710`.
- `web.publicUrl`: the address people open when the board sits behind a reverse proxy, e.g.
  `https://board.example.com` (an origin only; plain `http` only on a loopback address).
- `auth.mode`: `local` (default) — the owner alone, from a keyed link; `google` — a team board on a
  server with Google sign-in, see [Team board on a server](#team-board-on-a-server).
- `database.kind`: `embedded` (default; `<runtimeDataPath>/modules/content/db`) or `server` (a Postgres
  server whose URL is the secret `modules.content.databaseUrl` in the root `secrets.local.json`).
- `owner.email`, `owner.name`: how the owner is recorded on approvals and edits (name defaults to the
  core `ownerName`).
- `timeZone`, `maxUploadMegabytes` (default 2048).
- `freeDiskPercent` (default 15): under this free part of the disk, elephant files with a source are
  freed (spec 021, [feature page](../../../docs/features/elephant-files.md)).
- `backup.directory`, `backup.keepDays` (default 14): daily backup, see below.

## First run

1. Ask the agent for the board link (`content_board_link`, in your own chat with it) and open it in your
   browser. The link carries a key stored in `<runtimeDataPath>/modules/content/board.key`; delete that
   file and restart to revoke all links and sessions.
2. Create a space (simple or team), add its target accounts (the `social` account id with its network,
   or any id with network `manual`) and permit agents for it. Agents must also be listed in
   `modules.content.agents`.

## Team board on a server

With `auth.mode: "google"` the board is for a team: people sign in with Google and are known by
their Google email. The owner adds members to spaces by that email; a person sees only the spaces
they belong to, someone signed in but added nowhere sees none, and whoever signs in with
`owner.email` is the owner. The keyed link is off in this mode.

```json
"web":   { "host": "127.0.0.1", "port": 4710, "publicUrl": "https://content.example.com" },
"auth":  { "mode": "google", "clientId": "<id>.apps.googleusercontent.com" },
"owner": { "email": "owner@gmail.com" }
```

The OAuth client's secret is `modules.content.googleClientSecret` in `secrets.local.json`; its
redirect URI is `<web.publicUrl>/auth/callback`; HTTPS comes from a reverse proxy that keeps the
`Host` header. Optional `auth.sessionDays` (default 30). **Setting it all up on a server — DNS,
HTTPS, the Google client, Docker — is a runbook for an AI agent: [DEPLOY.md](DEPLOY.md).**

Sessions are cookies signed with `<runtimeDataPath>/modules/content/signin.key` (its own key, apart
from `board.key` of the keyed links); signing out forgets them in that browser, and deleting
`signin.key` with a restart signs everyone out. Removing a person from a space takes effect at once.

## Board page and API

One HTML page (`web/ui.html`, served from `src/` also in a built service) over a JSON API: [docs/http-api.md](docs/http-api.md).

## Backup and restore

With `backup.directory` set (keep it off the data disk, e.g. a synced cloud folder), the module writes
`content-backup-YYYY-MM-DD.json` daily and copies new material files to `files/` there; older JSON files
are pruned after `keepDays`. To restore, stop Densemble and run into an empty data folder:

```sh
npm run content-restore -- /backups/content-backup-2026-12-12.json /path/to/runtime/data/modules/content
# into a Postgres server: CONTENT_DATABASE_URL=postgres://… npm run content-restore -- <backup.json> <module data folder>
```

## Layout

```text
src/modules/content/
├── index.ts          module definition and wiring
├── abilities.ts      content_* abilities for agents
├── settings.ts       settings schema
├── DEPLOY.md         runbook: the board for a team on a server (Google sign-in)
├── social.ts         the part of social's public API used (types from ../social/api.ts)
├── reels.ts          the part of reels' public API used (types from ../reels/api.ts)
├── docs/http-api.md  the board's JSON API
├── db/               Postgres access (embedded and server) and migrations
├── core/             board rules, views, files, publisher, editor (vertical video variants), export, backup
├── model/            types, reasons and video network limits
├── web/              HTTP server, Google sign-in and the board page
└── cli/restore.ts    restore from a backup
```
