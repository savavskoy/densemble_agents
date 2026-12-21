# Content module

Densemble module `content`: a board from ideas to scheduled posts, in spaces, for the instance's
own agents and people (spec 012, first slice). Built only on the module SDK (`../core-api.js`); no
personal data, account ids or credentials live in the code.

Status: first slice for a board on the owner's own computer — local sign-in by a keyed link, simple and
team spaces, fixed columns, versions, approvals, materials and checklists, a chat with the agent in each post (its own
conversation through the core's module conversations, not Telegram), scheduling through `social` or by hand, daily backup and export. Data lives in Postgres: embedded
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

### Settings (`modules.content.settings`)

- `web.host` / `web.port`: where the board is served, default `127.0.0.1:4710`.
- `database.kind`: `embedded` (default; `<runtimeDataPath>/modules/content/db`) or `server` (a Postgres
  server whose URL is the secret `modules.content.databaseUrl` in the root `secrets.local.json`).
- `owner.email`, `owner.name`: how the owner is recorded on approvals and edits (name defaults to the
  core `ownerName`).
- `timeZone`, `maxUploadMegabytes` (default 2048).
- `backup.directory`, `backup.keepDays` (default 14): daily backup, see below.

## First run

1. Ask the agent for the board link (`content_board_link`, in your own chat with it) and open it in your
   browser. The link carries a key stored in `<runtimeDataPath>/modules/content/board.key`; delete that
   file and restart to revoke all links and sessions.
2. Create a space (simple or team), add its target accounts (the `social` account id with its network,
   or any id with network `manual`) and permit agents for it. Agents must also be listed in
   `modules.content.agents`.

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
├── social.ts         the part of social's public API used (types from ../social/api.ts)
├── docs/http-api.md  the board's JSON API
├── db/               Postgres access (embedded and server) and migrations
├── core/             board rules, views, files, publisher, export, backup
├── model/            types and reasons
├── web/              HTTP server and the board page
└── cli/restore.ts    restore from a backup
```
