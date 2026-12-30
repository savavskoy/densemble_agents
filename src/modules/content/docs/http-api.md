# Board HTTP API

The module serves the board on `web.host:web.port` (default `127.0.0.1:4710`). The page `GET /` is one
self-contained HTML file (`src/modules/content/web/ui.html`, served from `src/` also in a built service); everything else is JSON under
`/api`, files under `/files` and network previews under `/preview`.

## Access

- On the owner's computer (`auth.mode: "local"`) the board opens from a link with a key,
  `http://127.0.0.1:4710/?key=<key>` (the ability `content_board_link` returns it). The server answers with
  a `content_session` cookie (HttpOnly, SameSite=Strict) and redirects to `/`. The visitor is the owner.
- On a team board (`auth.mode: "google"`, setup in [DEPLOY.md](../DEPLOY.md)) people sign in with Google instead;
  the keyed link is off. `GET /auth/login[?back=#p-…]` sends the browser to Google (authorization code flow with
  PKCE, `state`, `nonce`, `prompt=select_account`; a short-lived `content_signin_<state>` cookie, SameSite=Lax, holds
  each flow), `GET /auth/callback` checks the ID token (issuer, audience, `azp`, nonce, `sub`/`iat`/`exp`, RS256
  signature by Google's keys) and a verified `email`, sets the `content_session` cookie (HttpOnly, SameSite=Strict,
  `auth.sessionDays`) and redirects to `/` or the `back` link. A failed sign-in is an HTML page (`401`, `502` when
  Google is out of reach) with the cause. `POST /auth/logout` clears the session. The visitor is the person with that
  email; `owner.email` is the owner. On https both cookies are `Secure` and named with the `__Host-` prefix.
- Every request must carry the cookie; a missing or wrong cookie gets `401 {ok:false, code:"CONTENT_DENIED"}`, on a
  team board with `login: "/auth/login"` added.
- `POST` requests must send `Content-Type: application/json` (uploads: any type) and an `Origin` equal to the
  board's own origin (browsers do this); otherwise `403`.
- The `Host` header must be the configured host and port, or the host of `web.publicUrl` (DNS-rebinding guard);
  `Origin` may also be `web.publicUrl` (never its plain-http twin).

## Conventions

- Success: `200 {ok:true, ...}`. Failure: `4xx {ok:false, code, message}`; `code` is a fixed `CONTENT_*` code,
  `message` is Ukrainian text for people (cause + fix). `CONTENT_CONFLICT` (409) means someone saved a newer
  version: reload the post and redo the change. `CONTENT_MISSING_MATERIALS` (409) carries `detail` with the
  open items; repeat with `force: true` to move anyway.
- Times are epoch milliseconds in responses; `at` in requests is an ISO 8601 string with time zone or epoch ms.
- Authors are ids: `person:<email>` or `agent:<id>`; responses add `authorName` next to them.

## Types

```ts
type Column = "drafts" | "work" | "ready" | "approved" | "scheduled" | "comment" | "published";
// comment («Потребують першого коментаря», spec 014): every network is out, a first comment is still owed
// "ready" (approval) exists only in a team space; "approved" is the Planning queue («Черга планування»).
type PublishState = null | "waiting" | "handed" | "due" | "missed" | "failed";
// waiting: scheduled, not yet due; handed: given to `social`, waiting for its outcome;
// due: time came, publish by hand (code CONTENT_HANDED_OVER: the video already waits in the network's app); missed: time passed while Densemble was off; failed: `social` failed (cause in code/cause).

interface SpaceInfo {
  id: string; name: string; kind: "simple" | "team";
  role: "owner" | "member"; columns: Column[];
  members: { email: string; name: string; approver: boolean }[]; agents: string[];   // approver: may approve in a team space
  accounts: { account: string; label: string; network: string }[];   // network "manual" = always by hand
  commands: { all: string[]; networks: Record<string, string[]> };    // quick commands above a post's chat
}

interface Wait { reason: "material" | "approval" | "schedule" | "publish_by_hand" | "first_comment"; detail?: string }

/** One network of a post (a tab in the post window): its own text, shared media, checklist, approval and time. */
interface Net {
  account: string; label: string; network: string; on: boolean;      // off: its text stays, it is not published
  state: "waiting" | "handed" | "due" | "missed" | "failed" | "published" | null;
  code: string | null; cause: string | null; url: string | null;
  comment: "owed" | "added" | null;                                  // its first comment once out (spec 014)
  text?: string;                                                     // in PostView only
  firstComment?: string; commentLimit?: number;                      // in PostView only; "" when none
  commentAuto?: boolean;                                             // in PostView only; social adds the first comment itself (spec 017)
  title?: string;                                                    // in PostView only; a vertical video's YouTube Shorts title, "" when none (spec 018)
  video?: { name: string; title: number | null; text: number; textName: "description" | "caption"; maxSeconds: number } | null;
                                                                     // in PostView only; limits of a video network (youtube, instagram, tiktok), else null
}

interface Card {
  id: string; ideaId: string; ideaTitle: string; title: string; why: string; format: string;
  column: Column; version: number; nets: Net[];
  cover: { materialId: string; kind: "photo" | "video"; url: string } | null;    // first media item
  mediaCount: number;
  noVideo: boolean;                                                  // a vertical video (format "vertical") without its video: «немає відео»
  missing: { id: string; description: string; assignee: string | null; expects: string | null }[];
  at: number | null;                                                 // one time for all its networks
  publishState: PublishState | null;                                 // the most urgent state of its networks
  code: string | null; cause: string | null; url: string | null;
  approvals: { step: "team" | "owner"; by: string; byName: string; via: string | null; version: number; at: number }[];
  comments: number; thinking: boolean;                               // the agent is answering in its chat
  commentsOwed: number;                                              // first comments not yet marked added
  waits: Wait | null;                                                // what it waits on from the viewer
  updatedAt: number;
  publishedAt: number | null;                                        // when it was published (latest network), else null
  elephants: string[];                                               // its idea's elephant ids, main first (spec 015)
}

interface ChecklistItem {
  id: string; ideaId: string; postId: string | null; description: string;
  assignee: string | null;                                           // member email
  expects: "video" | "photo" | "audio" | "file" | null;              // a slot: accepts only that type
  slot: number | null;                                               // place in the post's media for a slot of a post
  done: boolean; materialId: string | null;
}

interface IdeaCard {
  id: string; title: string; body: string; source: string; author: string; authorName: string;
  state: "open" | "set_aside" | "done"; proposed: { account: string; format: string }[];
  createdAt: number; openItems: number; posts: number; thinking: boolean;   // the agent is writing drafts from it
  elephants: string[];                                               // elephant ids, main first (spec 015)
}

/** Spec 015: directions group elephants (big themes) and colour them. */
interface DirectionInfo { id: string; name: string; color: string; position: number }   // ordered by position
interface ElephantInfo {
  id: string; name: string; direction: string | null;               // direction id; null: none (colour #80878A)
  archived: boolean; favourite: number | null;                       // favourite order; null: not a favourite
  createdAt: number; updatedAt: number;                              // active = not archived and not a favourite
}
// Palette: #7A5C9E #548A83 #3F6E9E #B8613D #4E8A5A #C3962C #A0466B. A new direction takes the first colour no
// direction of the space uses, else palette[count % 7].

interface MaterialInfo { id: string; name: string; mime: string; kind: "video" | "photo" | "audio" | "file"; bytes: number;
  addedBy: string; addedByName: string; createdAt: number; url: string;    // url = /files/<id>
  width: number | null; height: number | null; duration: number | null;   // a video's size and seconds, probed by `reels` (spec 018); null when unknown
  source: string; freed: boolean; fetching?: true }                        // spec 021: the link it came from; its content left the disk; coming back

interface Version { n: number; text: string; media: { materialId: string }[]; author: string; authorName: string; note: string; createdAt: number }

interface CommentInfo { id: string; author: string; authorName: string; text: string; forAgent: boolean; createdAt: number; voice?: VoiceInfo }

/** A voice message; its text is the message's `text`, "" until recognised. Absent once the sound is swept. */
interface VoiceInfo { id: string; url: string; duration: number; peaks: number[]; state: "recognising" | "ready" | "failed"; cause: string | null }
```

## Endpoints

| Method and path | Body / query | Response |
| --- | --- | --- |
| `GET /api/me` | | `{ me: {email, name}, owner: boolean, ownerName: string, auth: "local" \| "google", voice: boolean (speech can be recognised), spaces: SpaceInfo[], waiting: number }` |
| `GET /api/board-chat?space=<id>` | | `BoardChatView`: the person's board chat in the space (spec 019), its current session only; created on first read |
| `POST /api/board-chat?space=<id>` | `{ text, attachments?: materialId[], screen?: { view?: "board" \| "mine" \| "calendar", filter?: string } }` (`text` may be `""` with attachments, spec 021) | `BoardChatView`; the space's first agent answers in the person's own board conversation (not Telegram, not a post's chat), with `screen` (what the board shows: FR-004; never stored). `/new` starts a new session (the agent forgets the earlier one, the model is kept), `/stop` and `/model [name]` as in a post's chat: nothing is stored, and the reply adds `notice` |
| `POST /api/board-chat/voice?space=<id>` | `{ audio, duration, peaks, screen? }`: `audio` is base64 of a WebM, Ogg or MP4 recording, `duration` in seconds (up to 600), `peaks` up to 100 loudness values 0–100 | `BoardChatView` with the message at once, its `voice.state` `recognising`; the agent answers once it has the text |
| `POST /api/voices/<id>/retry` | `{}` | `{}`: recognises a failed voice message again (its author only; `CONTENT_CONFLICT` when it has not failed) |
| `GET /voices/<id>` | `Range` supported | the sound; a board chat's only for its person; `404` once swept (30 days) |
| `GET`/`POST /api/board-chat/model?space=<id>` | `{ model }` (owner) | as `/api/posts/<id>/model`, for the board chat |
| `GET /api/board?space=<id>` | | `{ space: SpaceInfo, ideas: IdeaCard[] (open), posts: Card[], directions: DirectionInfo[], elephants: ElephantInfo[] }` |
| `GET /api/waiting` | | `{ items: (Card & { spaceId, spaceName })[] }` — everything waiting on the viewer |
| `GET /api/set-aside?space=<id>` | | `{ ideas: IdeaCard[] }` |
| `GET /api/ideas/<id>` | | `{ idea: IdeaCard, checklist: ChecklistItem[], materials: MaterialInfo[], posts: Card[], space: SpaceInfo, comments }` |
| `POST /api/ideas/<id>/ask` | `{ text? }` | `{ idea: IdeaCard }` — the space's agent writes drafts from the idea (its own conversation); `idea.thinking` while it works |
| `POST /api/ideas` | `{ space, title, body?, elephants?: string[] }` | `{ idea: IdeaCard }` |
| `POST /api/ideas/<id>/elephants` | `{ elephants: string[] }` | `{ idea: IdeaCard }` — replaces the idea's elephants in order (first = main; repeats dropped); any column, including published; no version, approvals, column or `updatedAt` change |
| `POST /api/ideas/<id>` | `{ title?, body?, state?: "open" \| "set_aside" }` | `{ idea: IdeaCard }` |
| `POST /api/ideas/<id>/delete` | | `{ deleted: true }` — the idea with its posts, checklist, comments and material files; only while none of its posts went past In work (`CONTENT_WRONG_COLUMN`) |
| `POST /api/ideas/<id>/checklist` | `{ description, expects?, assignee?, postId? }` | `{ item: ChecklistItem }` |
| `POST /api/checklist/<id>` | `{ done?: boolean, remove?: true, description? }` | `{}` — `description` renames the item; not a version, approvals stay. A vertical video's checklist is read-only to people while it is a draft (`CONTENT_WRONG_COLUMN`) |
| `POST /api/materials/<id>/delete` | | `{ removed: true }` — not while the material is the media of any version or an agent's variant (`CONTENT_MATERIAL_IN_USE`, 409); for a vertical video not while it is a draft; the file stays on disk |
| `GET /api/posts/<id>` | | `PostView` (below) |
| `POST /api/posts/<id>/version` | `{ texts?: {account: text}, media?: {materialId}[], on?: {account: boolean}, textOnly?: {account: boolean}, firstComments?: {account: text}, titles?: {account: title}, title?, expectedVersion }` | `PostView` — only In work; omitted parts stay; a blank first comment or title clears it; over the network's comment limit → `CONTENT_COMMENT_TOO_LONG`. A vertical video: `media` is `[]` or one video, `titles` only for YouTube (≤100, `CONTENT_TEXT_TOO_LONG`), networks only youtube/instagram/tiktok (`CONTENT_NETWORK_NOT_VIDEO`), no `textOnly` |
| `POST /api/posts/<id>/script` | `{ script }` | `PostView` — a vertical video's script: In work only for people; not a version, so approvals and the column stay |
| `POST /api/posts/<id>/variants/<variantId>/choose` | | `PostView` — ✓ on a ready variant: it becomes the post's only media in a new version recorded under the viewer, approvals cleared; In work only |
| `POST /api/posts/<id>/comment-added` | `{ account, added?: boolean }` | `PostView` — marks a published network's first comment added (`added: false` undoes it while the post is in `comment`); when none is owed the post is published |
| `POST /api/posts` | `{ idea?, space?, title?, accounts: string[], column: "drafts" \| "work", format?: "post" \| "vertical" }` | `PostView` — a post a person starts by hand, with empty texts for `accounts`: from `idea`, or from `space` with an optional `title` (a new idea of that title holds it; without one the post and idea are untitled — shown as «Без назви» — until the first saved text names them by its first line, at most 6 words); it goes to review only with text or media in every network that is on (`CONTENT_EMPTY_POST`) |
| `POST /api/posts/<id>/title` | `{ title }` | `PostView` — renames the card in any column but Published; not a version, so the column, approvals and place on the board stay |
| `POST /api/posts/<id>/action` | `{ action, version?, force?, comment?, at?, url?, account? }` | `PostView`, or `{deleted:true}` |
| `POST /api/posts/<id>/comments` | `{ text, forAgent: boolean, screen?: { network?, unsaved?: {account: text}, review?: {position, total}, script?, titles?: {account: title} } }` | `PostView`; with `forAgent` the post's agent answers in the chat (its own conversation, not Telegram), and `screen` (what the writer has open: FR-034) goes to it with this message only, never stored; accounts not of the post are ignored. With `forAgent`, `/stop` and `/model [name]` are commands (FR-030): nothing is saved, and the reply adds `notice` (text for the person) |
| `POST /api/posts/<id>/voice` | as `/api/board-chat/voice`, `screen` as in `/comments` | `PostView`; a voice message to the post's agent |
| `GET /api/posts/<id>/model` | | `{ available, canChange, agentId?, current?, models?: {id, name}[], reason? }`: the model the post's agent answers with in this chat (FR-029); `available: false` when the core cannot list models |
| `POST /api/posts/<id>/model` | `{ model }` | same as GET; owner only (`CONTENT_ROLE_REQUIRED`), from the next message, this post only; `CONTENT_MODEL_UNKNOWN` for a model not offered |
| `POST /api/upload?idea=<id>&item=<itemId?>&name=<file name>` | raw file bytes, `Content-Type` of the file | `{ material: MaterialInfo }`; `&attach=1`: sent in the post's chat, allowed while a vertical video is a draft |
| `POST /api/upload?elephant=<id>\|library=<space>\|chat=<space>&name=<file name>` | raw file bytes | spec 021: an elephant's file, the space's shelf («Постійні файли») or an attachment of the person's board chat; `{ material, existing? }`, `existing: true` when that elephant or the shelf has the same content already. Content the space has already is stored once |
| `GET /api/files?space=<id>&elephant=<id?>` | | `{ files: MaterialInfo[] }`: an elephant's files, or the shelf without `elephant`; newest first, freed ones included |
| `POST /api/files/<id>` | `{ name?, source? }` | `{ material }`: rename, set or clear (`""`) the source link (http/https) |
| `POST /api/files/<id>/delete` \| `/free` \| `/fetch` | `{}` | delete the file; free it (an elephant's file with a source: its content leaves the disk); fetch a freed file back from its source in the background |
| `POST /api/files/<id>/use` | `{ idea }` | `{ material }`: the file as a material of the idea, sharing the stored file (no copy) |
| `POST /api/ideas/<id>/keep` | `{ keep }` | keep (or stop keeping) the idea's files after its posts are done |
| `GET /api/storage?space=<id>` | | `{ total, totals: { elephant, library, working, chat }, soon, soonAt, disk: { free, total } \| null, biggest[] }`: bytes on disk, what goes within 7 days, the 20 biggest files (`id, name, kind, bytes, source, freeable, uses[]`) |
| `GET /files/<materialId>` | `Range` supported; `?download=1` for attachment | the file; `410` `CONTENT_FILE_FREED` / `CONTENT_FILE_GONE` once its content left the disk |
| `POST /api/spaces` | `{ name, kind }` (owner) | `{ space: SpaceInfo }` |
| `POST /api/spaces/<id>` | `{ name? }` (owner) | `{ space: SpaceInfo }` |
| `POST /api/spaces/<id>/members` | `{ email, name?, approver? }` add or change (`approver` omitted keeps it), `{ email, remove: true }` remove (owner) | `{ space: SpaceInfo }` |
| `POST /api/spaces/<id>/agents` | `{ agentId, remove?: true }` (owner) | `{ space: SpaceInfo }` |
| `POST /api/spaces/<id>/accounts` | `{ account, label, network }` add, `{ account, remove: true }` (owner) | `{ space: SpaceInfo }` |
| `POST /api/spaces/<id>/commands` | `{ network?, commands: string[] }`: replaces the shared set, or one network kind's set (`[]` drops it); up to 12, 1–80 characters (owner or member) | `{ space: SpaceInfo }` |
| `POST /api/spaces/<id>/directions` | `{ name }` | `Zoo` |
| `POST /api/directions/<id>` | `{ name?, color?, position? }`: `color` from the palette; `position` moves it, the others are renumbered | `Zoo` |
| `POST /api/directions/<id>/delete` | | `Zoo` — its elephants stay, without a direction |
| `POST /api/spaces/<id>/elephants` | `{ name, direction?: id \| null }` | `Zoo & { elephant: ElephantInfo }` |
| `POST /api/elephants/<id>` | `{ name?, direction?: id \| null, state?: "favourite" \| "active" \| "archived", favourite?: number }`: a new favourite goes last; archiving drops it from favourites; `favourite` moves a favourite to that place | `Zoo` |
| `POST /api/elephants/<id>/delete` | | `Zoo` — detached from all ideas; ideas and posts stay |
| `GET /api/export?space=<id>` | (owner) | JSON download of the space |

`Zoo` is `{ directions: DirectionInfo[], elephants: ElephantInfo[] }`, the whole space's. Directions and elephants
are managed by anyone with a role in the space (owner, members, its agents); names are trimmed and must not be
empty (`CONTENT_BAD_INPUT`); an id of another space or unknown is `CONTENT_ELEPHANT_UNKNOWN` (404).

`action` values:

- `work` — Drafts → In work. `drafts` — In work → Drafts. `delete` — delete a post in Drafts or In work.
- `ready` — from In work: to Ready in a team space; straight to the Planning queue in a simple space, owner only, recorded as his approval (`force: true` to move with open checklist items). A vertical video moves on only with its video (`CONTENT_VIDEO_MISSING`, never skipped by `force`), a YouTube title (`CONTENT_TITLE_MISSING`) and texts within limits (`CONTENT_TEXT_TOO_LONG`); `schedule` checks the same.
- `remove_network` — with `account` and `version` (the version the viewer saw): takes a network out of a post in Drafts or In work altogether (its tab, text, title and first comment), in a new version; the column stays, and another network that is on must stay (`CONTENT_BAD_INPUT`).
- `approve` — with `version` (the version the viewer saw). `send_back` — with `comment`, Ready → In work. Both only in a team space, by an approver or the owner.
- `back` — back to In work without a comment, from review (who may approve) or from the Planning queue / Scheduled before any network went out (who may schedule).
- `schedule` — with `at`; also reschedules a scheduled post. `unschedule` — back to the Planning queue.
- `published` — mark a scheduled post's network (`account`, optional `url`) published by hand; without `account`, every network not out yet.

```ts
interface BoardChatView {                         // spec 019: one per person per space
  agentId?: string;                               // the space's first agent; absent: the space has no agent
  messages: { id: string; author: string; authorName: string; text: string; createdAt: number; voice?: VoiceInfo }[];  // author: person:<email> | agent:<id> | content (a note)
  thinking: boolean;                              // the agent is answering; re-read until false
  notice?: string;                                // the result of /new, /stop or /model, for the person only
}

interface PostView {
  post: Card; idea: IdeaCard; space: SpaceInfo;
  nets: Net[];                                    // with each network's text of the current version
  media: (MaterialInfo & { alt: string | null; item: string | null })[];   // shared media, in order
  memes: (MaterialInfo & { template: string | null; inMedia: boolean })[];  // suggested by an agent; not part of the post
  current: Version; versions: Version[];          // Version: { n, texts: {account: text}, media, textOnly, firstComments: {account: text}, author, note }; oldest first
  checklist: ChecklistItem[]; materials: MaterialInfo[];
  approvals: Card["approvals"];                   // including cleared ones? no: current only
  comments: CommentInfo[];                        // oldest first; forAgent ones are messages to the agent
  agentThinking: boolean;                         // the agent is answering in this post's chat; re-read until false
  allowed: { edit: boolean; work: boolean; drafts: boolean; ready: boolean; approve: boolean; send_back: boolean;
             schedule: boolean; unschedule: boolean; published: boolean; delete: boolean; rename: boolean;
             comment_added: boolean;
             script: boolean; checklist: boolean; choose: boolean };   // spec 018: edit the script, the checklist and materials, press ✓ on a variant
  // A vertical video (post.format === "vertical", spec 018) adds:
  script?: string;                                // the brief for people; never published, not part of a version
  video?: (MaterialInfo & { warnings: string[] }) | null;   // the video in the slot (the only media); warnings: not vertical, too long for a network that is on
  variants?: VariantInfo[];                       // the agent's edits, oldest first; shown in the chat where they appeared (createdAt)
  // `materials` then leaves out the variants' files and every video that was ever in the slot (they stay in `versions`).
}

interface VariantInfo {
  id: string; n: number;                          // «Варіант n»
  state: "rendering" | "ready" | "failed";
  percent: number | null;                         // 0–100 while rendering; re-read the post until it is ready or failed
  material: MaterialInfo | null;                  // the rendered video, once ready
  chosen: boolean;                                // it is the post's video now («✓ У прев'ю»)
  code: string | null; cause: string | null;      // why it failed, e.g. CONTENT_EDIT_INTERRUPTED
  note: string; segments: { material: string; from: number; to: number; text?: string }[];
  author: string; authorName: string; createdAt: number; doneAt: number | null;
}
```
