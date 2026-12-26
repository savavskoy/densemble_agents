# Elephant files, chat attachments and storage (content, spec 021)

Spec: `oleh/programming/projects/densemble/specs/021-elephant-files/spec.md` in the knowledge base.

## What it does

- **Files of an elephant.** The elephant card (ⓘ) has a «Файли» gallery: drop files or press «＋»;
  «⋯» on a tile renames it, sets its source link (e.g. the YouTube video it was downloaded from),
  downloads or deletes it (a second click confirms). Every member of the space sees them.
- **Постійні файли.** The same gallery in the space settings, for files needed again and again
  (logo, fonts, intro). They never expire.
- **Using them.** «🐘» next to «+» in a post's media (and «🐘 З файлів слона» in an idea) puts a file
  of the card's elephants or of the shelf into the post or idea without uploading it again.
- **Chat attachments.** «📎», drag and drop or paste in the board chat, and «📎» or paste in a post's
  chat. The agent gets every file with the message (`Attached: m-… "name" (kind, bytes)`). In a
  post's chat a file becomes a material of the post's idea; a board chat file stays private to its
  person.
- **One copy on disk.** Records with the same content in a space share one stored file; the file is
  removed when the last record lets it go.
- **Lifecycle.** An hourly sweep removes a post's files 7 days after all posts of its idea are
  Published (the post shows «Файли зникнуть DD.MM · Залишити»; after that, «Файли прибрано»), and
  board chat files nobody sent or that belong to an earlier session (after 1 hour) or are older
  than 30 days. Ideas set aside or kept with «Залишити» keep their files. Elephant and shelf files
  stay until deleted; deleting an elephant deletes its files.
- **Freeing.** «Сховище» in the space settings shows what the space takes, the free disk, what goes
  soon and the 20 biggest files. «Звільнити» frees an elephant file with a source: its content
  leaves the disk, the record stays. Below `freeDiskPercent` free disk the sweep frees such files
  itself, least recently used first, and tells the owner once per space. A freed file comes back
  from its source on first use (a click on its tile, or an agent fetching it), via `reels.download`.
- **Agents.** `content_files` (by elephant or by source link, so a YouTube link finds the file that
  is that video), `content_file_add`, `content_file_update`, `content_material_attach` `from`,
  `content_material_fetch` (100 MB and more as a hard link, so `reels_prepare` reads the elephant's
  video in place and never downloads it again). `INSTRUCTIONS.md` tells agents to look before
  downloading and to hand reels over as one ticket per reel.

## Configuration

`modules.content.settings.freeDiskPercent` (default 15). Uploads keep the existing
`maxUploadMegabytes` limit (default 2048): a long podcast in high resolution may need it raised.

## Limits

- A file belongs to one elephant (or the shelf); no folders, no editing on the board.
- Only YouTube sources can be fetched back, and only while `reels` runs.
- The idea's own chat has no separate attachment box: its «Файли» section already holds files the
  agent reads with the idea.
- `reels` still keeps its own cuts in its folder; only `content`'s files follow the lifecycle.
- Backups (format `densemble-content-backup/6`) copy every stored file once; restoring older formats
  works.

## Code and tests

- Model and rules: `src/modules/content/core/board.ts` (files section), `core/storage.ts`,
  migration 11 in `db/schema.ts`.
- HTTP: `web/server.ts` (`/api/upload`, `/api/files`, `/api/storage`, `/api/ideas/<id>/keep`),
  documented in `src/modules/content/docs/http-api.md`.
- Page: `web/ui.html` (block «файли (spec 021)»).
- Agents: `abilities.ts`, `INSTRUCTIONS.md`.
- `reels`: `ReelsApi.download` in `src/modules/reels/api.ts`, `service.ts`.
- Tests: `tests/unit/content/files.test.ts`.
