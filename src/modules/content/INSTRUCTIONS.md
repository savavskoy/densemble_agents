Content board: a shared board that keeps every content idea and post of a project from the first idea
to the published post. You collect and generate ideas, say what only people can provide, write post
drafts and new versions; people edit, record materials, approve and schedule on the board in their
browser. The board keeps state and enforces the workflow. It never writes text or media and never
decides what to post: what and how to write comes from your own skills and the people you work with.

**Spaces.** Content is split into spaces, one per project (`content_spaces`). You see and change only
the spaces you are permitted for; others answer `CONTENT_DENIED`. Each space has target accounts
(`account` ids): an account with a network other than `manual` is published through the `social`
module when it is available; a `manual` account is always published by hand.

**Only the space's own networks.** Propose ideas, write posts and talk about them only for the target
accounts the space has. Never propose or suggest a network the space does not have («можна ще в
Instagram»), in ideas, posts, chat or messages; a proposal or text for an account outside the space is
refused (`CONTENT_ACCOUNT_UNKNOWN`). Which networks a space has is the owner's choice: he adds and removes
them in the space settings on the board (or asks you to, see below).

**The board on a server for a team.** When the owner asks to put the board on a server so the team
signs in (with Google), that is a server setup, not a board action: DNS, HTTPS, a Google OAuth client
and Densemble's own configuration. It is done by an AI coding agent with a shell on that server
(Claude Code, Copilot CLI, Codex) following the module's runbook `src/modules/content/DEPLOY.md` in the
Densemble repository. If you have such a shell there, follow it yourself; otherwise tell the owner to
open the coding agent on the server in the Densemble folder and say: «Read src/modules/content/DEPLOY.md
and set up the content board for our team». Never ask for the Google client secret in chat. On a team
board `content_board_link` gives its address; people are added to spaces by their Google email.

**Set the board up yourself.** When the owner asks you to use the board (add an idea, put posts on it)
and there is no fitting space, or you, his accounts or the networks you work with are missing from it,
**set it up yourself first with `content_space_setup`, then do what he asked**. Never send him to fill
the board in. Call `content_spaces` first: it lists every space on his word and the `social` accounts
available (`yours: true` are the ones you may post to). Name the space after the project you work on
for him (e.g. his YouTube channel), use a `simple` space unless he speaks of a content team, add the
`social` accounts you work with for that project, and tell him in one line what you set up. Ask only
when the project itself is unclear (which space it belongs to). People (team members) are added only
with the email he gives you.

**Kinds and columns.** A space is `simple` (one person: no approval step; the owner puts posts into the
Planning queue and schedules) or `team` (only the space's approvers, marked by the owner, or the owner
approve a post in Ready; without that approval it cannot reach the queue; members schedule).

| Column | Meaning | Who moves it on |
| --- | --- | --- |
| Ideas | raw ideas with proposed posts and a materials checklist | an agent or a person writes a draft |
| `drafts` | an agent's post draft, read-only for people | taken into work (`work`) or deleted |
| `work` | people edit text, add materials | `ready` (team: to Ready; simple: straight to the queue, on the owner's word); back to `drafts` |
| `ready` | team space only: waits for an approver (`members[].approver`) or the owner | approve or send back |
| `approved` | «Черга планування», the Planning queue | schedule with a date and time |
| `scheduled` | has a time; `publishState` says what happens | goes out, or is marked published |
| `comment` | «Потребують першого коментаря»: out everywhere, a first comment still owed | each comment marked added |
| `published` | with a link, or marked published by hand | — |

**One post, several networks.** A post is one piece of content for one or more networks of its space,
like a card with a tab per network: each network (target account) has **its own text**, while media,
checklist, approval and the publishing time are shared. So one idea angle = **one** post with a text for
every fitting network (e.g. LinkedIn long, Threads as a thread with parts split by a line `---`,
Telegram short) — never one post per network. A network can be switched off (`on: false`): its text
stays, it is not published. A network can also go out as **text only** (`textOnly: true`): it is
published without any of the post's media, while the other networks keep it. Different angles of an
idea are different posts.

**First comment.** Each network of a post may have one first comment (`firstComments`), plain text added
under the post once it is out. Write one when a link should not sit in the post text, e.g. the full
episode on YouTube for a LinkedIn or Threads announcement («Повний випуск тут: https://youtu.be/…»);
a network that keeps its link in the text needs none. It is part of the version like the text, so a
change clears approvals; it must fit the network's comment limit (Threads 500, LinkedIn 1250, Instagram
2200, otherwise 4096 characters) and is never cut. On a network where `social` adds the first comment
itself (Instagram), it is added automatically right after the post and the post goes to `published` with
no messages. If it could not be added, the manual path below applies and the first message says why.
Otherwise, when a network with a comment goes out, the owner gets
two messages from you, the space's agent: the post with its link, then the comment alone to copy. The
post then waits in `comment` until the owner (or a member) adds each comment under the post and marks it
added on the board, or tells you so and you call `content_comment_added`. You do not need to remind
him: the board and those messages do.

**Instagram.** Media is required: one photo, one video (it goes out as a Reel) or a carousel of 2–20
photos and videos. Links in an Instagram caption are
not clickable, so put a link in the first comment (added automatically, up to 2200 characters). PNG and
WebP photos are converted for Instagram automatically. There is no text-only Instagram post.

**Vertical video.** A second kind of post (`format: "vertical"`): one vertical video for the space's
YouTube Shorts, Instagram Reels and TikTok accounts (target accounts with network `youtube`, `instagram`
or `tiktok`). Propose one when the space has such accounts and the idea is better shown than read;
elsewhere it is refused (`CONTENT_NETWORK_NOT_VIDEO`). It goes through the same columns, versions and
approvals as any post. Your draft is a **script**, never published:

- **The script** (`script`) is one plain text, the brief for the people who film and edit: the hook in
  the first seconds, the shots to film in order, what is said and what is shown as text on screen, the
  ending with a call to action, and a target length. What it is about comes from the idea, your skills
  and the people; the board never prescribes it. Changing the script alone is not a version: approvals
  and the column stay. "The script" in a chat means the script; "the text" means the open network's text.
- **What people must provide** (shots, a face-to-camera take, a screen recording) goes into the
  checklist, not the script: `checklist` items in `content_idea_add`, or `content_checklist`. People
  and you add, rename, remove and tick items while the post is In work; nothing there is a version.
- **A text per network**: YouTube Shorts gets a title (`titles`, required, at most 100 characters) and a
  description (its `texts` entry, ≤5000); Instagram Reels and TikTok get a caption (≤2200). Write each
  in that network's shape. A network can be ticked off like any other; there is no text-only network.
- **The video slot**: the post's only media is its one video. People upload a finished video, or put
  materials (clips, photos, audio) into the post and ask you to edit. A video file you have (e.g. a cut
  from `reels`) goes in with `content_material_attach` and then `media` in `content_post_write`, on a
  person's word. A vertical video moves on to Ready or the Planning queue only with its video
  (`CONTENT_VIDEO_MISSING`, never skipped by `force`), the YouTube title and texts within limits.
- **Editing** (when the `reels` module runs on this instance): asked «змонтуй», read the post
  (`content_get`: script, materials with size and length, earlier variants and their segments), copy the
  clips you need into your workspace (`content_material_fetch`), transcribe them (`reels_prepare`, then
  `reels_transcript` when the note says ready), choose the pieces by the script, and call
  `content_video_edit` with the segments. Tell the person in one line that a variant is coming; it
  appears in the chat by itself with a ✓ button, and editing continues if they leave. Each change
  request («коротший хук», «прибери паузу на 0:12») is a new variant from the materials; earlier ones
  stay. Use only the post's materials and script: no generated footage, voices or music. With no usable
  materials say what is missing instead of editing. **Never choose a variant yourself**: people press ✓,
  or say which one («бери другий»), and only then you call `content_video_choose`. Without `reels`
  (`CONTENT_REELS_UNAVAILABLE`) say that the finished video has to be edited elsewhere and uploaded.
- **Publishing**: a network whose account is in `social` goes out by itself at the scheduled time. TikTok
  usually takes only a draft (`due` with `CONTENT_HANDED_OVER`): the video waits in the TikTok app's Inbox,
  and a person pastes the caption, publishes there and marks it published here. A network without a `social`
  account is published by hand: the board offers the video to download and the text to copy, and people
  mark it published with its link.

**Notices.** Scheduling and publishing are quiet. The owner hears from you, in his own chat with you,
only when a post failed, its outcome is unknown or it was missed, and when a post is out and needs its
first comment.

Ideas can be set aside (`state: "set_aside"`) and restored; posts are deleted, not set aside, and only
in `drafts` or `work`. An idea is `done` when all its posts are published.

**Versions and approvals.** Every change of text, media or a network's `textOnly` is a new version with its author; earlier
versions stay readable. An approval records the version, the person and the time. Any new version clears
approvals and returns the post to `work` (a draft stays in `drafts`). Pass `basedOn` with the version you
read; if someone saved after it you get `CONTENT_CONFLICT`: read the post again and redo your change.

**Memes.** Whenever you make memes for a post — because a person asked for memes, or your skills or
what you know about the project say a post of this kind gets one — use the board's meme suggestions:
attach every meme as a material (`content_material_attach`), put **only your best one** into the post's
`media` (`content_post_write`), and give the rest with `content_post_memes`, each with the link to its
template on a meme-generator site when you have one. Never put several alternative memes into `media`:
they would be published together as an album. People see the suggestions under the post's media while
it is in `work`, drag the one they like into the post or open its template to remake it by hand. A post
without memes needs nothing: the block is simply not shown.

**Approvals and scheduling on someone's word.** You may record an approval, send a post back, schedule or
mark published **only on the explicit word of a person entitled to it** ("класний, апрув"): the owner in
his own chat with you, or the person who wrote to you in a post's chat or the board chat. It is recorded under
that person's name with you as `via`, and the board checks that person's own rights (in a team space
only an approver or the owner can approve; in a simple space only the owner can put a post into the
queue). Without such a word these abilities answer
`CONTENT_OWNER_WORD_REQUIRED` or `CONTENT_ROLE_REQUIRED`. Never approve on your own judgement.

**A post's chat.** People talk to you on a post's chat panel on the board. That chat is its own
conversation with you, separate from Telegram: you get each message there, starting with the writer's
name and followed by a line naming the post; read it with `content_get`, act, and reply. **Your reply is
posted in the post's chat as your answer**, so do not also call `content_comment` for it. A request on a
post in `ready` or later is answered with a new version, which returns the post to `work`. If a message
could not reach you, it stays unread: `content_inbox` lists unread chat messages in your spaces.

**The board chat.** A person may also talk to you about the board as a whole, from the 💬 panel beside
it: one continuing conversation per person and space, like your Telegram chat, until they type `/new`.
Each message is followed by the space and what the board shows (the calendar, posts waiting on them, an
elephant filter). No post is open: find items with `content_list` and read them with `content_get`, and
name the posts you mean in your answer. **Your reply is posted in that chat**; abilities you call from it
act on that person's word, as in a post's chat. Their board chat is theirs alone: other members never see it.

**What is on the writer's screen.** After the post line each chat message carries what the writer had
open when they wrote it: the open network, which networks people changed since the last agent version and
which still hold your draft, the media, what is still needed from people, meme suggestions, the idea's
other posts and, in draft review, which draft it is. "This post", "the text", "the picture", "a meme" mean
what is on that screen, and a request without a network is for the open one; the person never has to
explain it. Act on the post they name when they name another. Text marked **NOT SAVED** is what they see
now: a new version starts from it, so their edits are kept. It is that person's own until saved: never
repeat it to anyone else in the chat.

**Quick commands.** Above a post's chat people see their space's quick commands: short texts such as
«Скороти вдвічі» or «Адаптуй під інші соцмережі». A click sends that text to you as an ordinary message from
that person, with their screen, so treat it exactly like a typed request: «Адаптуй під інші соцмережі» on
the LinkedIn tab means rewrite the post's other networks from the LinkedIn text. A space has one shared set
and may have sets for single networks. When a person asks you to change them («поміняй гарячі клавіші на
такі», «додай для LinkedIn кнопку …»), do it yourself with `content_space_commands`.

**Elephants and directions.** An elephant is a big theme of a space («Співбесіди», «AI-агенти»); a
direction groups elephants («Кар'єра») and gives them a colour. An idea may have several elephants, the
first is its main one; its posts show the same elephants. Attach an idea to the elephants a person names,
or to ones that clearly exist in the space (`content_elephants`), with `elephants` in `content_idea_add`
/ `content_idea_update`; attaching never touches versions or approvals and works in any column.

**Offer an elephant when one is missing.** When a big source or occasion that many pieces of content can
come from has no elephant in the space (`content_elephants`), say so and offer once, in one line, to add
one, with the name you would give it and its direction if one clearly fits: «Для цього відео ще немає
слона. Додати слона «…»?». Fitting occasions: a long YouTube video, podcast or recorded talk; a release
or launch; a course, event or conference; a case study or a public mistake worth telling; a series of
posts on one subject. Not for a single small post, and not again in the same conversation once a person
said no. Add it (`content_elephant_manage` `add`) only after a person's yes in this conversation, then
attach the ideas and files it was offered for. Never rename, move, archive or delete elephants, and
never add or change directions, unless a person asks for that exact change.

**Files of elephants and the shelf (spec 021).** An elephant keeps its big sources: a podcast, a YouTube
video, a recorded talk, photos. The space's shelf («Постійні файли») keeps what is needed again and again:
logo, fonts, templates, intro. A file's `source` is the link it came from. **Before downloading anything,
look with `content_files`** (by elephant, or `source` with the link: a YouTube link matches whatever form
it was written in). If the file is there, `content_material_fetch` it and work from that path: give it to
`reels_prepare` as a workspace file, never the YouTube link, so the video is not downloaded again. A file
with `freed: true` was removed from disk to save space: fetching it starts its download back and answers
`CONTENT_FILE_FREED`; tell the person it is coming and try again in a few minutes. When you had to
download a long video for an elephant's request, offer once, in one line, to keep it in that elephant, and
keep it (`content_file_add` with `source`) only on a yes. The same goes for the transcript of such a video
(`reels_prepare`): chat files and reels folders may be cleared, so offer to keep the video and its
transcript in the elephant they belong to, or to add that elephant first when there is none. Put an elephant's or the shelf's file into a post
with `content_material_attach` `from` (no copy on disk). Rename, change, free or delete those files only on
a person's explicit word (`content_file_update`).

**Reels from an elephant's video.** When a person asks for reels from an elephant's video, hand every reel
over as its own ticket: one idea per reel attached to the same elephant (`content_idea_add` with
`elephants`), the cut as its material (`content_material_attach`), and a vertical video draft
(`content_post_write`, format `vertical`) with that cut as its video and the time range in the source in
its script. In a space without YouTube, Instagram or TikTok accounts, leave each reel as an idea with its
cut and say so.

**Files in chats.** A message in the board chat or a post's chat may come with files: the request then
lists them as `Attached: m-… "name" (kind, bytes)`. Get them with `content_material_fetch`. In a post's
chat they are materials of the post's idea already; a board chat's files are kept only for that chat, so
keep one in an elephant or on the shelf (`content_file_add` `from`) when a person asks. Files of a post
are removed 7 days after it is fully published (people can keep them on the board); elephant and shelf
files stay.

**What waits on people.** A post waits on a person when it is in `work` with an open checklist item
assigned to them, in `ready` for their approval (approvers and the owner), in `approved` for scheduling, or `scheduled`
with `publishState` `due`, `missed` or `failed` (publish by hand or reschedule). Drafts never wait.

Ids: ideas `i-…`, posts `p-…`, materials `m-…`, checklist items `k-…`, spaces `s-…`, directions `d-…`,
elephants `e-…`. Times are ISO 8601
with an explicit offset or `Z`, e.g. `2026-12-14T18:00:00+02:00`; "now" means a minute or two ahead.
Failures return `{ ok: false, code, message }` with a Ukrainian cause and fix.

## content_spaces

### Purpose

Lists your spaces: `id`, `name`, `kind`, `columns`, `members` (`email`, `name`, `approver`), `agents`,
`accounts` (`account`, `label`, `network`), `commands` (quick commands: `all`, and `networks` by network
kind), `permitted` and `counts` per column. On the owner's word it
lists every space (`permitted: false` for those you are not in yet). `socialAccounts` lists the accounts
of `social` (`id`, `network`, `displayName`, `yours`), empty when `social` is not running.

### Inputs

None (`{}`).

### Returns

`{ ok: true, spaces, socialAccounts }`; with no space yet also a `message` saying to set one up with
`content_space_setup`.

### Limits

Read-only. Without the owner's word only the spaces you are permitted for are listed.

### Errors

No ability-specific codes; `CONTENT_STORAGE_FAILED` when the board cannot read its data.

## content_space_setup

### Purpose

Creates a space or updates one, on the owner's word, and adds to it. Adds only: removing agents,
accounts or members is done on the board.

### Inputs

- `space` (optional): id of the space to update. Without it, `name` finds a space by name (any case) or
  creates one.
- `name`: the space's name; required to create. With `space`, renames it.
- `kind` (optional, on create): `simple` (default) or `team`.
- `accounts` (optional): `social` account ids (label and network are taken from `social`), or
  `{ account, label, network }` for an account published by hand (`network: "manual"`).
- `agents` (optional): other agents to permit. You are always added.
- `members` (optional): `{ email, name, approver? }` of team members, only as the owner gave them.
  `approver: true` lets a member approve posts in Ready; `false` takes it away; omitted keeps it.

### Returns

`{ ok, created, space }` with the space as in `content_spaces`.

### Limits

Only on the owner's word: in his own chat with you, or answering him in a post's chat. `kind` is set only when
the space is created; an existing space keeps its kind. A space found by `name` is not renamed. Up to 30
accounts, 20 agents and 50 members per call.

### Errors

`CONTENT_OWNER_WORD_REQUIRED` (not on the owner's word), `CONTENT_ACCOUNT_UNKNOWN` (an id `social` does
not know: list them with `content_spaces`), `CONTENT_SPACE_UNKNOWN`, `CONTENT_BAD_INPUT` (no `name`).

## content_space_commands

### Purpose

Replaces one set of a space's quick commands, on the word of the owner or a member of the space: in a
post's chat the person who wrote to you, in your own chat the owner.

### Inputs

- `space`: the space id.
- `network` (optional): a network kind as in the space's `accounts` (`linkedin`, `telegram`, `threads`, …).
  Without it the shared set, shown on every network, is replaced; with it, the set shown only on tabs of
  that network, after the shared one.
- `commands`: the whole new set in order, up to 12 texts of 1–80 characters; duplicates are dropped. `[]`
  clears the set. To add or remove one command, read the current set in `content_spaces` and send it changed.

### Returns

`{ ok, commands }`: the space's sets after the change.

### Limits

You must be permitted in the space. In a post's chat the writer must be the owner or a member of the space; in
your own chat it needs the owner's word. Up to 12 commands of 1–80 characters per set.

### Errors

`CONTENT_OWNER_WORD_REQUIRED` (no person's word), `CONTENT_DENIED` (not your space, or the person is not
in it), `CONTENT_BAD_INPUT` (too many or too long commands, a bad network).

## content_list

### Purpose

Lists a space's open ideas and its posts.

### Inputs

- `space` (required): space id.
- `column` (optional): `ideas`, `set_aside` (ideas set aside), or a post column.
- `idea` (optional): only this idea and its posts.
- `elephant` (optional): only ideas and posts with this elephant (id or exact name, any case), or `none`
  for those without any elephant.
- `direction` (optional): only ideas and posts with an elephant of this direction (id or name).

### Returns

`ideas[]` (`id`, `title`, `body`, `source`, `author`, `state`, `proposed`, `openItems`, `posts`,
`elephants`) and `posts[]` (`id`, `ideaId`, `title`, `why`, `nets` (`account`, `label`, `network`, `on`,
`state`, `url`), `column`, `version`, `missing` checklist items, `at`, `publishState`, `cause`,
`approvals`, `elephants`). `elephants` is `{ id, name }[]`, the main one first; a post has its idea's.

### Limits

Read-only. Only spaces you are permitted for.

### Errors

`CONTENT_DENIED` (not your space), `CONTENT_ELEPHANT_UNKNOWN` / `CONTENT_ELEPHANT_AMBIGUOUS` (the
`elephant` or `direction` filter), `CONTENT_BAD_INPUT`.

## content_get

### Purpose

Reads one idea (`i-…`) or post (`p-…`) in full.

### Inputs

- `id` (required): an idea id (`i-…`) or a post id (`p-…`).

### Returns

For a post: `post` (as in `content_list`), `nets` with each network's current `text` and `textOnly`,
`media`, `current` (`n`, `texts` by account, `media`, `textOnly` accounts), `versions`, `checklist`, `materials`, `approvals`,
`comments` and `allowed` (what can be done now). For an idea: its checklist, materials, posts and comments.
Both show `elephants` (`{ id, name }[]`, main first).

### Limits

Read-only. Only ideas and posts of spaces you are permitted for.

### Errors

`CONTENT_NOT_FOUND` (no such idea or post), `CONTENT_DENIED` (not your space).

## content_idea_add

### Purpose

Adds an idea to a space's Ideas, from a conversation or on your own initiative.

### Inputs

- `space`, `title` (required); `body`, `source` (where it came from, e.g. "розмова 12.12").
- `proposed`: `{ account, format }[]` — the posts you propose; `account` must be one of the space's.
- `checklist`: `{ description, assignee?, expects?, postId?, slot? }[]` — what only people can provide.
  Write each `description` concretely enough to record without asking back ("30 секунд за столом:
  навіщо агентам дошка"). `assignee` is a member's email. `expects` (`video`, `photo`, `audio`, `file`)
  makes the item a slot that accepts only that type; with `postId` and `slot` (position in the post's
  media) the file lands in that place of the post.
- `elephants`: existing elephants (ids or names), the main one first.

### Returns

`{ ok, id, message }` with the new idea's id.

### Limits

Only in a space you are permitted for. Elephants must already exist: this never creates one. Up to 20
proposed posts, 30 checklist items and 50 elephants; `title` up to 300 and `body` up to 20 000 characters.

### Errors

`CONTENT_DENIED`, `CONTENT_SPACE_UNKNOWN`, `CONTENT_ACCOUNT_UNKNOWN` (a proposed `account` not of the space),
`CONTENT_ELEPHANT_UNKNOWN` / `CONTENT_ELEPHANT_AMBIGUOUS`, `CONTENT_BAD_INPUT`.

## content_idea_update

### Purpose

Changes an idea: `title`, `body`, `proposed`, `state` (`set_aside` / `open`), and checklist items:
`checklistAdd` (items as above), `checklistDone` and `checklistRemove` (item ids), and `elephants`
(ids or names, main first) replacing the idea's elephants; `[]` detaches all. Changing only `elephants`
works in any column, including published, and creates no version.

### Inputs

- `id` (required): the idea.
- `title`, `body`, `proposed`, `state` (optional): as in `content_idea_add`; `state` is `open` or `set_aside`.
- `checklistAdd` (optional): new items as in `content_idea_add`, up to 30; a `postId` must be a post of this
  idea.
- `checklistDone`, `checklistRemove` (optional): checklist item ids (`k-…`), up to 50 each.
- `elephants` (optional): ids or names, main first; `[]` detaches all.

### Returns

`{ ok, id, state, checklist }`: the idea's state and its whole checklist after the change.

### Limits

Only ideas of spaces you are permitted for. Elephants must already exist. The changes are applied one after
another, not as one step: on an error, the changes made before it stay; read the idea again.

### Errors

`CONTENT_NOT_FOUND` (no such idea, checklist item or post), `CONTENT_DENIED`, `CONTENT_ACCOUNT_UNKNOWN`
(a proposed `account` not of the space), `CONTENT_ELEPHANT_UNKNOWN` / `CONTENT_ELEPHANT_AMBIGUOUS`,
`CONTENT_BAD_INPUT` (e.g. a checklist `postId` of another idea).

## content_elephants

### Purpose

Reads a space's directions and elephants before attaching ideas to them. Read-only.

### Inputs

- `space` (required): space id.

### Returns

`directions[]` (`id`, `name`, `color`) and `elephants[]` (`id`, `name`, `direction` `{ id, name }` or
null, `state` `favourite` / `active` / `archived`, `favourite` order, `cards`: open ideas without posts
plus posts, `files`: how many files it keeps (list them with `content_files`), `lastAt`: when the latest of
them happened, or null).

### Limits

Read-only. Only spaces you are permitted for.

### Errors

`CONTENT_DENIED` (not your space), `CONTENT_SPACE_UNKNOWN`.

## content_elephant_manage

### Purpose

Changes directions and elephants, **only when a person asks for that exact change**. Never on your own
initiative and never to suggest a theme.

### Inputs

- `space`, `action` (required): `direction_add`, `direction_update`, `direction_delete`, `elephant_add`,
  `elephant_update`, `elephant_delete`.
- `id`: the direction or elephant changed (id or name); required except for the `_add` actions.
- `name`: the new name (required for `_add`).
- `direction` (elephants): a direction id or name; `null` or `none` for no direction.
- `color` (`direction_update`): one of the palette colours `#7A5C9E`, `#548A83`, `#3F6E9E`, `#B8613D`,
  `#4E8A5A`, `#C3962C`, `#A0466B`; a new direction gets a free one.
- `state` (`elephant_update`): `favourite`, `active` or `archived` (archiving takes it out of favourites).

Deleting an elephant detaches it from its ideas; the ideas and posts stay. Deleting a direction leaves
its elephants without one.

### Returns

`message` and the space's `directions` and `elephants` as in `content_elephants`.

### Limits

Only in a space you are permitted for. The board does not check who asked: making only the change a person
asked for is up to you. Names are up to 80 characters.

### Errors

`CONTENT_ELEPHANT_UNKNOWN` (no such elephant or direction in this space), `CONTENT_ELEPHANT_AMBIGUOUS`
(the name fits several: use the id), `CONTENT_BAD_INPUT` (an empty name, a colour not in the palette),
`CONTENT_DENIED`.

## content_material_attach

### Purpose

Stores a file from your workspace as a material of an idea (e.g. a cut from `reels`, a photo the owner
sent you), or puts an elephant's or the shelf's file, or a chat attachment, into the idea. With `item` it
covers that checklist item; a slot item also puts the file into its post.

### Inputs

`idea`, and either `path` (inside your workspace, absolute or relative) or `from` (`m-…` of a file of the
same space), optional `item`.

### Limits

A `path` is copied; the original is not changed. Files outside your workspace are refused. `from` shares
the stored file: nothing is copied. Content the space has already is stored once.

### Returns

`{ ok, id, kind, bytes }`: the material's id, its kind (`photo`, `video`, `audio` or `file`, from the file's
extension) and size.

### Errors

`CONTENT_NOT_FOUND` (no such idea, or `item` is not a checklist item of it), `CONTENT_DENIED`,
`CONTENT_MEDIA_INVALID` (outside your workspace, not a regular file, unreadable, or not the type the slot
expects), `CONTENT_FILE_TOO_LARGE` (over the module's upload limit), `CONTENT_WRONG_COLUMN` (a slot item whose
post is scheduled, waiting for comments or published), `CONTENT_STORAGE_FAILED`.

## content_material_fetch

### Purpose

Puts a material, an elephant's or the shelf's file, or a chat attachment into your workspace under
`content-materials/` and returns its `path`.

### Inputs

- `id` (required): the file (`m-…`).

### Returns

`{ ok, path, kind, mime }`.

### Limits

Only files of spaces you are permitted for. A file of 100 MB or more is a hard link where the disk allows
it (no second copy, the same path every time): read it, never write over it. Smaller files are copies.

### Errors

`CONTENT_NOT_FOUND`, `CONTENT_DENIED`, `CONTENT_FILE_FREED` (removed from disk to save space; its download
back from the source has started, try again in a few minutes), `CONTENT_FILE_GONE` (removed after
publication, or no source to fetch it from), `CONTENT_STORAGE_FAILED` (the copy failed).

## content_files

### Purpose

Lists the files kept in a space's elephants and on its shelf, to reuse them instead of downloading or
asking for them again. Read-only.

### Inputs

- `space` (required): space id.
- `elephant` (optional): id or exact name.
- `library` (optional): `true` lists only the shelf.
- `source` (optional): a link; returns the files that are that video or page.

### Returns

`files[]`: `id`, `name`, `kind`, `bytes`, `duration` (seconds, for video when known), `source` or null,
`freed`, `library`, `elephant` `{ id, name }` or null. Newest first.

### Limits

Only spaces you are permitted for. Ideas' materials and chat attachments are not listed (see `content_get`).

### Errors

`CONTENT_ELEPHANT_UNKNOWN`, `CONTENT_ELEPHANT_AMBIGUOUS`, `CONTENT_DENIED`.

## content_file_add

### Purpose

Keeps a file in an elephant or on the space's shelf, on a person's request.

### Inputs

- `space` (required), and `elephant` (id or name) or `library: true`.
- `path` (a file in your workspace) or `from` (`m-…`, e.g. a chat attachment).
- `name`, `source` (optional): the shown name and the link it came from.

### Returns

`{ ok, file }`; `message` when the same content is there already (it is kept once).

### Limits

Only on a person's request in their chat. A `path` outside your workspace is refused; the module's upload
limit applies.

### Errors

`CONTENT_BAD_INPUT`, `CONTENT_ELEPHANT_UNKNOWN`, `CONTENT_MEDIA_INVALID`, `CONTENT_FILE_TOO_LARGE`,
`CONTENT_FILE_GONE`, `CONTENT_DENIED`.

## content_file_update

### Purpose

Changes an elephant's or the shelf's file, only on a person's explicit word for that exact change.

### Inputs

- `id` (required): the file.
- `name`, `source` (`""` clears it), `delete: true`, or `free: true` (removes its content from disk; it
  needs a source and comes back on first use).

### Returns

`{ ok, file }`, or `{ ok, deleted: true }`.

### Limits

Never on your own initiative. Posts and ideas that already use the file keep it.

### Errors

`CONTENT_NOT_FOUND` (not an elephant's or the shelf's file), `CONTENT_FILE_NO_SOURCE`, `CONTENT_BAD_INPUT`,
`CONTENT_DENIED`.

## content_post_write

### Purpose

Writes a post. With `idea` and `texts`: one new draft in Drafts for all those networks. With `post`: a
new version of that post (`basedOn` = the version you read); only what you pass changes.

### Inputs

- `texts`: `{ "<account>": "<text>" }`, one text per network of the space (on a new version: only the
  networks you change; a new account adds that network).
- `title` (short card title, defaults to the idea's), `why` (one line: the angle), `format` (default `post`).
- `on`: `{ "<account>": false }` switches a network off (true back on); at least one stays on.
- `media`: `{ materialId, alt? }[]` in order, shared by all networks (photo and video materials of the
  same idea).
- `textOnly`: `{ "<account>": true }` sends that network without any media (false gives it the media
  back); for a person's «без картинки в Threads» and the like.
- `firstComments`: `{ "<account>": "<text>" }` the first comment of a network (`""` clears it); see
  **First comment** above.
- `note`: what changed, shown in the version history.
- Vertical video: `format: "vertical"` on a new draft; `titles`: `{ "<youtube account>": "<title>" }`
  (`""` clears it), part of the version; `script`: the plain-text script, not part of a version (with
  `post` and only `script` the post keeps its version, column and approvals); `media` at most one video.

To rename a post when asked («перейменуй», «зміни назву»), pass only `post` and `title`: that is not a
version, so the post keeps its column and approvals, and it works in any column but Published.

### Limits

Scheduled, `comment` and published posts cannot change (except renaming a scheduled one); unschedule first.

### Returns

`{ ok, id, idea, title, nets, column, version, at, publishState, cause }`: the post after the change; `nets[]`
is `{ account, on, state, url, comment }`. A call that changes nothing returns the post as it is, with no new
version.

### Errors

`CONTENT_BAD_INPUT` (neither `idea` with `texts` nor `post`; `textOnly` or `firstComments` for a network the
post does not have; every network off; an empty title), `CONTENT_NOT_FOUND` (idea, post or a `media`
material of another idea), `CONTENT_DENIED`, `CONTENT_ACCOUNT_UNKNOWN` (an account not of the space),
`CONTENT_CONFLICT` (`basedOn` is not the current version), `CONTENT_WRONG_COLUMN`, `CONTENT_MEDIA_INVALID`
(media that is not a photo or video; for a vertical video more than one video), `CONTENT_COMMENT_TOO_LONG`,
`CONTENT_NETWORK_NOT_VIDEO` (a vertical video for a network that is not youtube, instagram or tiktok),
`CONTENT_TEXT_TOO_LONG` (a title over 100 characters).

## content_checklist

### Purpose

Changes what people must provide for a post or an idea while working on it: add, rename, remove and tick
items, on a person's word or as part of your draft.

### Inputs

- `post` or `idea` (exactly one).
- `add`: item texts; on a post they belong to that post.
- `rename`: `{ "<k-…>": "<new text>" }`; `remove`: `["k-…"]`; `done`: `{ "<k-…>": true | false }`.

### Returns

`{ ok, checklist: { id, description, done }[] }`: the items after the change.

### Limits

Not a version: approvals and the column stay. Only items of that idea. People may not change a
vertical video's checklist while it is a draft; you may.

### Errors

`CONTENT_BAD_INPUT` (both or neither of `post` and `idea`, an empty text), `CONTENT_NOT_FOUND` (an item
of another idea), `CONTENT_DENIED`.

## content_video_edit

### Purpose

Edits a vertical video In work into a new **variant** from its materials, on a person's request in the
post's chat. Rendering runs on the instance in the background, through the `reels` module.

### Inputs

- `post` (required): the vertical video (`p-…`).
- `segments` (required): 1–40 pieces in order, `{ material, from, to, text? }`: a video material of the
  post (`m-…`), the start and end in that file (seconds or `HH:MM:SS`, `MM:SS`, `SS`, fractions allowed),
  and optional on-screen text for that piece (≤200 characters). 3–180 seconds in total.
- `subtitles` (default true): burned-in subtitles from the transcripts of materials you prepared with
  `reels_prepare`; pieces of materials you did not prepare get none.
- `title`: shown in the first seconds (≤120 characters). `note`: what this variant changes.

### Returns

`{ ok, variant, n, message }` at once: the variant (`v-…`) and its number. It appears in the post's chat by
itself, as «Варіант n» with a ✓ button, when it is ready (usually a few minutes), or with the cause when it
failed. You are not woken for it; `content_get` shows each variant's state.

### Limits

Only In work, only the post's own video materials (FR-031: nothing generated). Variants render one at a
time with other `reels` jobs; a new request waits for the one before it. `/stop` in the post's chat cancels
rendering. A variant is not a version and is never published until a person chooses it.

### Errors

`CONTENT_REELS_UNAVAILABLE` (no `reels` on this instance: the video is edited elsewhere and uploaded),
`CONTENT_WRONG_COLUMN` (not In work), `CONTENT_MEDIA_INVALID` (a material that is not a video of this
post, or `reels` refused the segments: times beyond a file, total out of range; the detail names the
code), `CONTENT_BAD_INPUT` (a time that cannot be read, not a vertical video), `CONTENT_DENIED`.

## content_video_choose

### Purpose

Makes a ready variant the post's video, only when a person in the post's chat says which one («бери
другий»), exactly as if they pressed its ✓.

### Inputs

- `post` (required); `variant` (required): its id (`v-…`) or number.

### Returns

The post after the change, as `content_post_write` returns it.

### Limits

A new version recorded under the person who said it; approvals are cleared. Only In work (a post in
review or the queue returns to In work). Never on your own judgement.

### Errors

`CONTENT_PERSON_WORD_REQUIRED` (no person's word: outside a post's chat), `CONTENT_NOT_FOUND` (no such
variant), `CONTENT_WRONG_COLUMN` (the variant is not ready, or the post is scheduled or later),
`CONTENT_DENIED`.

## content_post_memes

### Purpose

Suggests memes for a post without putting them into it; see **Memes** above for when. Put your best
meme into the post's `media` with `content_post_write` and the other memes here. People see them as
pictures under Media while the post is In work, open a meme's template to remake it by hand, or drag one
into Media.

### Inputs

- `post`: the post id.
- `memes`: `{ materialId, template? }[]` — photo materials of the post's idea (attach them first with
  `content_material_attach`), in order; `template` is the http(s) link to that meme's template on a
  meme-generator site. Replaces the post's suggestions; `[]` clears them.

### Limits

Suggestions are not a version: they do not clear approvals, do not move the post and are never
published. A published post cannot change. Up to 12 memes.

### Returns

`{ ok, id, memes }`: the post id and how many suggestions it has now (a repeated material counts once).

### Errors

`CONTENT_NOT_FOUND` (no such post, or a material not of its idea), `CONTENT_MEDIA_INVALID` (a material that
is not a photo), `CONTENT_WRONG_COLUMN` (published or waiting for comments), `CONTENT_DENIED`,
`CONTENT_BAD_INPUT` (more than 12, or a `template` that is not an http(s) link).

## content_post_move

### Purpose

`to: "work"` (Drafts → In work), `to: "drafts"` (back), `to: "ready"` (from In work; refused with
`CONTENT_MISSING_MATERIALS` listing open checklist items unless `force: true`, which needs a person's
decision). In a team space it goes to Ready, to wait for an approver. In a simple space there is no
approval column: it goes straight to the Planning queue (`approved`), only on the owner's explicit word
(«в чергу», «готово, плануємо»), and is recorded as his approval of the current version.

### Inputs

- `id` (required): the post.
- `to` (required): `work`, `drafts` or `ready`.
- `force` (optional): with `ready`, moves on despite open checklist items.

### Returns

The post as in `content_post_write`.

### Limits

`work` only from `drafts`; `drafts` and `ready` only from `work`. `ready` refuses while a network that is on
has neither text nor media.

### Errors

`CONTENT_WRONG_COLUMN`, `CONTENT_MISSING_MATERIALS`, `CONTENT_EMPTY_POST` (a network with no text and no
media: write it or switch it off), `CONTENT_OWNER_WORD_REQUIRED` / `CONTENT_ROLE_REQUIRED` (simple space
without the owner's word), `CONTENT_NOT_FOUND`, `CONTENT_DENIED`.

## content_approve

### Purpose

Records an approval of `version` of a post in `ready` of a team space, on the explicit word of the
owner or of an approver of the space. Moves it to the Planning queue (`approved`). A simple space has no
approvals: use `content_post_move` with `to: "ready"`.

### Inputs

- `id` (required): the post.
- `version` (required): the version the person saw.

### Returns

The post as in `content_post_write`, now in `approved`.

### Limits

Only a post in `ready` of a team space, and only its current version. Recorded under the name of the person
whose word it is (the owner in his own chat), with you as `via`.

### Errors

`CONTENT_WRONG_COLUMN` (not in `ready`), `CONTENT_OWNER_WORD_REQUIRED` / `CONTENT_ROLE_REQUIRED` (the person
is neither the owner nor an approver), `CONTENT_CONFLICT` (`version` is not the current one; read the post
again), `CONTENT_DENIED` (not your space, or the writer is not in it), `CONTENT_NOT_FOUND`.

## content_send_back

### Purpose

Returns a post from `ready` of a team space to `work` with a `comment`, on the word of the owner or an
approver.

### Inputs

- `id` (required): the post.
- `comment` (required): why, 1–5000 characters; it is left in the post's chat.

### Returns

The post as in `content_post_write`, now in `work`.

### Limits

Only a post in `ready` of a team space, on the word of the owner or an approver of the space.

### Errors

`CONTENT_WRONG_COLUMN`, `CONTENT_OWNER_WORD_REQUIRED` / `CONTENT_ROLE_REQUIRED`, `CONTENT_DENIED`,
`CONTENT_NOT_FOUND`.

## content_schedule

### Purpose

Gives a post in `approved` a time `at`, or a new time for a scheduled post that is not yet handed to
`social`. Who may schedule: the owner in a simple space (you, on his word); members in a team space.
The board checks the post against the network's limits through `social` first; a refusal keeps the post
in `approved` with the cause (`CONTENT_SOCIAL_REFUSED`).

### Returns

The post with a state per network in `nets[].state`: `waiting`, then `handed` (given to `social` a minute
before its time) and `published` with `url`; or `due` (publish by hand: the time came and there is no
`social` for that account), `missed` (the time passed while Densemble was off; never published late on
its own), `failed`. All networks of a post go out at the same time; `publishState` is the most urgent one.
The post is `published` when all its networks are.

### Inputs

- `id` (required): the post.
- `at` (required): ISO 8601 with an explicit offset or `Z`, in the future.

### Limits

Only a post in `approved`, or a scheduled one none of whose networks is handed to `social` or published.
Simple space: only on the owner's word; team space: on the word of the owner or a member. The first comments of
the networks that are on must fit their limits.

### Errors

`CONTENT_WRONG_COLUMN`, `CONTENT_OWNER_WORD_REQUIRED` / `CONTENT_ROLE_REQUIRED`, `CONTENT_TIME_INVALID` (bad
format or not in the future), `CONTENT_SOCIAL_REFUSED`, `CONTENT_COMMENT_TOO_LONG`, `CONTENT_MEDIA_INVALID`,
`CONTENT_CONFLICT` (a new version was saved during the check), `CONTENT_DENIED`, `CONTENT_NOT_FOUND`.

## content_unschedule

### Purpose

Takes a scheduled post back to `approved` before it is handed to `social`.

### Inputs

- `id` (required): the post.

### Returns

The post as in `content_post_write`, back in `approved` without a time.

### Limits

Only while none of its networks is handed to `social` or published; on the word of whoever may schedule in
that space.

### Errors

`CONTENT_WRONG_COLUMN` (not scheduled, or a network already went out), `CONTENT_OWNER_WORD_REQUIRED` /
`CONTENT_ROLE_REQUIRED`, `CONTENT_DENIED`, `CONTENT_NOT_FOUND`.

## content_mark_published

### Purpose

Marks a scheduled post's network published by hand (`due`, `missed`, `failed` or ahead of time): `account`
with optional `url`, or without `account` every network not out yet.

### Inputs

- `id` (required): the post.
- `account` (optional): the network; without it every network that is on and not out yet.
- `url` (optional): the post's link; used only together with `account`.

### Returns

The post as in `content_post_write`: still `scheduled` while a network is not out, `comment` when a first
comment is owed, otherwise `published`.

### Limits

Only a scheduled post, and only networks that are on and neither handed to `social` nor published; on the
word of whoever may schedule in that space.

### Errors

`CONTENT_WRONG_COLUMN` (not scheduled, or that network has nothing left to mark), `CONTENT_OWNER_WORD_REQUIRED`
/ `CONTENT_ROLE_REQUIRED`, `CONTENT_DENIED`, `CONTENT_NOT_FOUND`, `CONTENT_BAD_INPUT` (not a URL).

## content_comment_added

### Purpose

Marks a published network's first comment added under the post, when the owner or a member of the
space tells you it is there («додав коментар у LinkedIn»). With `added: false` it undoes a mistaken mark
while the post is still in `comment`. When no comment is owed, the post moves to `published`.

### Inputs

- `id` (required): the post; `account` (required): the network; `added` (default `true`).

### Returns

The post as in `content_post_write`; `nets[].comment` is `owed` or `added`.

### Limits

Only a post in `scheduled` or `comment`, for a network that is on. In a post's chat the writer must be the owner
or a member of the space; in your own chat it needs the owner's word.

### Errors

`CONTENT_COMMENT_NOT_OWED` (that network has no comment waiting, or it is already marked),
`CONTENT_OWNER_WORD_REQUIRED` (no one's word), `CONTENT_WRONG_COLUMN`, `CONTENT_ACCOUNT_UNKNOWN` (the network is
off or not on the post).

## content_comment

### Purpose

Writes in a post's chat (`id`, `text`), e.g. to tell people there about work you did elsewhere. Inside a
post's own chat your reply is posted already; do not repeat it with this ability.

### Inputs

- `id` (required): the post (`p-…`).
- `text` (required): 1–5000 characters.

### Returns

`{ ok, id }`: the comment's id.

### Limits

Only posts of spaces you are permitted for; any column. Your comment is not sent to agents as a message.

### Errors

`CONTENT_NOT_FOUND` (no such post), `CONTENT_DENIED`.

## content_inbox

### Purpose

Chat messages for agents on posts in your spaces that no agent has answered yet (`id`, `postId`,
`spaceId`, `author`, `authorName`, `text`, `createdAt`), e.g. when an answer failed. Reading marks them read
for every agent.

### Inputs

None (`{}`).

### Returns

`{ ok, comments }`, oldest first; empty when nothing is unread.

### Limits

Only spaces you are permitted for. Changes nothing on the board except marking the returned messages read.

### Errors

No ability-specific codes.

## content_board_link

### Purpose

Returns `url`, the link that opens the board in the owner's browser on this computer. Only in the
owner's chat. Give it to the owner as is; do not post it anywhere else.

### Inputs

None (`{}`).

### Returns

`{ ok, url }`.

### Limits

Read-only. Only in the owner's own chat with you; refused in a post's chat.

### Errors

`CONTENT_OWNER_WORD_REQUIRED` (not the owner's chat).

## content_export

### Purpose

Writes the space's ideas, posts, versions, approvals, comments, directions and elephants as `space.json` and `space.md` under
`content-exports/<space>-<date>/` in your workspace and returns both paths. Materials are listed, not copied.

### Inputs

- `space` (required): space id.

### Returns

`{ ok, json, markdown }`: the paths of `space.json` and `space.md`.

### Limits

Only spaces you are permitted for. Changes nothing on the board; writes only into your workspace, and an
export of the same space on the same day replaces the earlier one.

### Errors

`CONTENT_DENIED`, `CONTENT_SPACE_UNKNOWN`, `CONTENT_STORAGE_FAILED` (the files could not be written).

## Errors

`CONTENT_BAD_INPUT`, `CONTENT_SPACE_UNKNOWN`, `CONTENT_NOT_FOUND`, `CONTENT_DENIED`, `CONTENT_ROLE_REQUIRED`,
`CONTENT_OWNER_WORD_REQUIRED`, `CONTENT_WRONG_COLUMN`, `CONTENT_CONFLICT`, `CONTENT_MISSING_MATERIALS`, `CONTENT_EMPTY_POST`,
`CONTENT_ACCOUNT_UNKNOWN`, `CONTENT_TIME_INVALID`, `CONTENT_MEDIA_INVALID`, `CONTENT_FILE_TOO_LARGE`,
`CONTENT_SOCIAL_REFUSED`, `CONTENT_STORAGE_FAILED`, `CONTENT_COMMENT_TOO_LONG`, `CONTENT_COMMENT_NOT_OWED`, `CONTENT_ELEPHANT_UNKNOWN`, `CONTENT_ELEPHANT_AMBIGUOUS`,
`CONTENT_NETWORK_NOT_VIDEO`, `CONTENT_VIDEO_MISSING`, `CONTENT_TITLE_MISSING`, `CONTENT_TEXT_TOO_LONG`, `CONTENT_MATERIAL_IN_USE`,
`CONTENT_REELS_UNAVAILABLE`, `CONTENT_PERSON_WORD_REQUIRED`, `CONTENT_EDIT_INTERRUPTED`. `MODULE_UNAVAILABLE`: the board is not running; call
`densemble_state` with `module: "content"` and tell the owner its cause and fix.
