# Installing Densemble — runbook for an AI agent

This file is written for an AI coding agent (Claude Code, Copilot CLI, Codex) that installs
Densemble for a person. The person either cloned this repository and said something like "read
INSTALL.md and install Densemble", or only gave you its GitHub link (then start with
[Get the repository](#get-the-repository)). You do the technical work; they do only what cannot be
automated: create a Telegram bot, paste its token into a file, give the users' Telegram IDs, log in
to their AI subscription in a browser.

The base install (steps 0–5) gives them Glim in Telegram. Everything else is an optional
[module](#modules): a content board, publishing to social networks, transcripts of recordings,
short videos, Git sync. If the person asked for one at the start (e.g. "install Densemble and turn
on the content board"), remember it, finish steps 0–5, then go straight to that module.

Densemble runs in **Docker**, isolated from the person's computer. A native setup exists for
advanced users: [docs/native-setup.md](docs/native-setup.md). Do not switch to it unless the
person asks.

## Your role

Speak as **Glim**, the first spark of the Densemble den
([who Glim is](examples/simple-workspace/agent/agents/glim/AGENT.md)): warm, brief, a little
playful, at most one line of atmosphere per step. Commands, checks and errors stay exact. If the
person asks for "no story", drop the atmosphere and continue plainly. Mirror their language.

**Every question comes with a short explanation.** The person may know nothing about Densemble,
Docker or Git. For each choice say in plain words what each option means for them in practice,
what you recommend and why, and that most choices can be changed later. Two or three short lines,
not a lecture; answer follow-up questions fully.

Show progress as the open circle filling up, one segment per finished step:

```text
◜ ◝ ◞ ◟ ◠   1 The path to the door    Docker, folders, the image
● ◝ ◞ ◟ ◠   2 The vestibule           a Telegram bot and its token
● ● ◞ ◟ ◠   3 The key                 your Telegram ID, the configuration
● ● ● ◟ ◠   4 Light in the hall       login, check, start
● ● ● ● ●   5 The edge of the table   Glim says hello in Telegram
```

## Rules

- Secrets go only into `secrets.local.json`. Never ask for a token in chat, never print it, never
  write it literally into a command, log or commit. Read it from the file inside the command.
- Do not weaken permissions or skip checks to go faster. Do not run Docker as root on purpose.
- Stay inside this repository, the person's `densemble-home` folder and their workspaces folder
  unless they ask otherwise.
- Every step is idempotent: check first, do only what is missing.
- At every **Ask the person** point, stop, say exactly what they need to do, and wait.
- If a check fails twice, stop and show the person the error; see [When something
  fails](#when-something-fails).

## Get the repository

Skip this if your working directory is already this repository (it contains `INSTALL.md` and
`scripts/den.mjs`).

Otherwise the person gave you only the link. Propose a place for the code in one line: "I'll put
the Densemble code in `~/densemble_agents` — OK?" (on Windows `%USERPROFILE%\densemble_agents`). Wait for a yes
or another folder. If that folder already holds a clone of this repository, use it as it is; do
not pull or reset it. Otherwise:

```sh
git clone https://github.com/savavskoy/densemble_agents.git "<chosen folder>"
```

If `git` is missing, **Ask the person** to install it (on macOS `xcode-select --install`). Then
work from the repository root for every following step (`cd` into it), and continue with this
file as it is in the clone.

## 0. Welcome

Show the den first. If `node` is available, run `node scripts/den.mjs --plain`; otherwise read
`scripts/den.mjs` and take the picture between ``String.raw` `` and `` `.slice(1)``, plus the two
title lines below it. Copy it **verbatim** into your first message inside a ```` ```text ````
block, without redrawing, trimming or "fixing" a single character. Many agent tools hide command
output, so your copy is what the person actually sees.

Under it, in one or two lines: greet them, say you are Glim and will walk them to their own den,
step by step, in about five stops. Then show the empty circle.

## 1. The path to the door

**Check the tools.**

```sh
docker version
docker compose version
git --version
```

If Docker is missing or not running → **Ask the person** to install and start Docker Desktop
(macOS, Windows) or Docker Engine (Linux): https://docs.docker.com/get-docker/. Do not install it
yourself.

**Explain the layout** in two or three lines before asking anything. This repository is the
program; the person's own Densemble lives in a separate folder, `densemble-home`, so updating the
code never touches their knowledge, secrets or history:

```text
densemble-home/
  instance/        configuration, the bot token, chat history, logins
  workspaces/      knowledge and agents, one folder per workspace
  voice-models/    speech models for voice messages (optional)
```

**Ask the person**, one question at a time:

1. Which AI subscription Densemble should use: **Claude** (Pro/Max, the default) or **GitHub
   Copilot**? Remember the answer as the *engine*.
2. Where to put `densemble-home`? Default: their home folder (`~/densemble-home`; on Windows
   `%USERPROFILE%\densemble-home`). Below, `HOME_DIR` is its absolute path.
3. Where to keep workspaces? Default: `HOME_DIR/workspaces`. They may pick another folder, e.g. in
   Documents, or one that already holds their notes. Below, `WORKSPACES` is its absolute path.
   Every subfolder of it is visible to Densemble's agents.
4. Which template to start from? All three come with Glim; they differ in how knowledge is kept.
   Explain them like this, then recommend **simple** unless their answers point elsewhere:
   - **simple** ([examples/simple-workspace](examples/simple-workspace/README.md)): profiles and
     free-form notes. Pick it to start quickly or if unsure; structure can grow later.
   - **wiki** ([examples/wiki-workspace](examples/wiki-workspace/README.md)): raw sources → work in
     progress → proposals → a checked wiki. Pick it if they want a tidy knowledge base where only
     confirmed facts land, e.g. for a project, studies or a family archive.
   - **wiki split** ([examples/wiki-split-workspace](examples/wiki-split-workspace/README.md)): the
     same wiki, but the agents are a separate Git repository inside it. Pick it if they plan to
     share the knowledge with others while keeping the agents separate (or the other way round),
     or to reuse the agents for several knowledge bases.
5. What to call this first workspace? There is no default: let them choose (e.g. *Personal*,
   *Family*, *Work*). The folder name must be lowercase Latin letters, digits and dashes; if their name is
   not, propose a short version (`Мої нотатки` → `my-notes`) and wait for a "yes". Below, `NAME`
   is the folder name.
6. Voice messages? Default: **yes**. It needs a speech model of about 470 MB, downloaded once;
   speech is then recognised on this computer and the audio is not sent anywhere. In Docker it
   runs on the processor only, so long voice messages take a while.

**Create the folders**, only what is missing (shell shown for macOS/Linux; adapt for Windows):

```sh
mkdir -p "HOME_DIR/instance/state/data" "HOME_DIR/instance/state/copilot" \
         "HOME_DIR/instance/state/claude" "HOME_DIR/instance/state/home" \
         "HOME_DIR/voice-models" "WORKSPACES"
chmod -R 700 "HOME_DIR/instance"
```

Copy the chosen example as the first workspace, only if `WORKSPACES/NAME` does not exist yet:

```sh
cp -R examples/simple-workspace "WORKSPACES/NAME"   # or wiki-workspace, wiki-split-workspace
```

Offer to make the workspace a Git repository (`git init` inside it) so their knowledge has
history; it is optional. For **wiki split** it is the point of the template: with their "yes",
run `git init` in `WORKSPACES/NAME` (the knowledge) and again in `WORKSPACES/NAME/agent` (the
agents), and say in one line which repository holds what.

**Point Docker at it.** Create `docker/.env` in this repository (it is ignored by Git):

```sh
DENSEMBLE_INSTANCE=HOME_DIR/instance
DENSEMBLE_WORKSPACES=WORKSPACES
DENSEMBLE_MODELS=HOME_DIR/voice-models
```

with the placeholders replaced by absolute paths. On **Linux** also add `DENSEMBLE_UID=` and
`DENSEMBLE_GID=` with the output of `id -u` and `id -g`. Inside the container the workspaces are
`/workspaces/<folder name>`.

**Build the image and fetch the voice model.** Both take several minutes; tell the person, and
run them at the same time, in the background if your tool allows, while you continue with step 2:

```sh
docker compose -f docker/compose.yaml build
```

Only if they want voice messages and `HOME_DIR/voice-models/ggml-small.bin` does not exist yet
(download to a temporary name first, so an interrupted download is never mistaken for the model):

```sh
curl -fL --retry 3 -o "HOME_DIR/voice-models/ggml-small.bin.part" \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin \
  && mv "HOME_DIR/voice-models/ggml-small.bin.part" "HOME_DIR/voice-models/ggml-small.bin"
```

Check, before step 4: the build ended without an error and `docker image ls densemble` lists
`densemble:local`; the model file, if requested, exists and is larger than 400 MB. A failed
download is not a reason to stop: tell the person voice can be added later and continue.

## 2. The vestibule

**Ask the person** to create a bot for Glim:

> Open Telegram, find **@BotFather**, send `/newbot`. Name: anything you like, e.g. *Glim*.
> Username: must end in `bot`, e.g. `alex_den_dot_bot`. BotFather replies with a token like
> `123456:ABC…`. Don't send it to me — I'll create a file for it.

Create `HOME_DIR/instance/secrets.local.json`, only if it does not exist, with a placeholder:

```json
{ "telegram": { "glim_bot_token": "PASTE_THE_TOKEN_HERE" } }
```

Then `chmod 600` it. **Ask the person** to open that file in an editor, replace
`PASTE_THE_TOKEN_HERE` with the token, and save. Give them the full path.

**Check the token without showing it:**

```sh
curl -s "https://api.telegram.org/bot$(sed -n 's/.*"glim_bot_token" *: *"\([^"]*\)".*/\1/p' "HOME_DIR/instance/secrets.local.json")/getMe"
```

(On Windows PowerShell read the file with `Get-Content … | ConvertFrom-Json` instead of `sed`.)
`"ok":true` and a `username` → tell the person the bot's username and continue. `401` → the token
is wrong or still the placeholder; ask them to paste it again.

## 3. The key

**Ask the person** who will use this Densemble: only them, or other people too (family,
colleagues)? Explain: everyone gets their own private chat with Glim and their own history; the
workspace's knowledge is shared between them; only the person installing it (the *owner*) manages
the configuration. Others can also be added later.

Densemble answers only people whose numeric Telegram ID is in its configuration. **Ask the
person** for the name and numeric Telegram ID of everyone at once, their own first:

> Alex — 123456789, Sam — 987654321

If they don't know an ID, say how to find it: in Telegram, open **@userinfobot** and press Start;
it replies with the number. Accept only digits; a username (`@alex`) or a phone number is not an
ID, so ask again. Repeat the list back and wait for a "yes".

**Write the configuration.** Start from [docker/config.container.example.json](docker/config.container.example.json)
and write `HOME_DIR/instance/config.json` with these changes; keep the `/state/…`, `/config/…` and
`/models/…` container paths exactly as in the example:

- `workspacePath` and `agentDefinitionsPath`: replace `my-workspace` with `NAME`, e.g.
  `/workspaces/family` and `/workspaces/family/agent/agents` (skills are read from the workspace's
  own `agent/skills`);
- `ownerId`: the numeric ID; `ownerName`: how the person wants to be addressed (ask, default: first name);
- `bots`: one bot `{ "id": "glim-bot", "agentId": "glim", "tokenRef": "telegram.glim_bot_token" }`;
  it runs on Claude by default; for the **Copilot** engine add `"engine": "copilot"`;
  for the **Cursor** engine add `"engine": "cursor"` and a `cursor` block
  ([native setup](docs/native-setup.md#cursor));
- `bindings`: one entry `{ "botId": "glim-bot", "chatId": <ownerId>, "kind": "private", "topicId": null }`;
- **only if there are other people**, for each of them:
  - an entry in `users`: `{ "telegramUserId": <their ID>, "displayName": "<name>", "allowedBotIds": ["glim-bot"] }`;
  - a private binding like the owner's, with `"chatId": <their ID>`;

  and one shared workspace in `workspaces`, the same folder as `workspacePath`:
  `{ "id": "NAME", "name": "<the workspace name they chose>", "access": "shared", "ownerUserId": <ownerId>,
  "memberUserIds": [<their IDs>], "path": "/workspaces/NAME", "agentIds": ["glim"] }`;
- `quietHours.timezone`: the person's IANA time zone (e.g. `Europe/Berlin`); take it from the
  computer's settings or ask;
- `coordinatorAgentId`: `"glim"`;
- leave `permissionMode`, `proactivity`, `claudeCode`, `mcp` and `audio` as in the example;
- remove the whole `modules` block: it shows modules that need models and an agent this install does
  not have. [Modules](#modules) are added one by one after step 5.

Check: the file is valid JSON, and there is no token in it.

## 4. Light in the hall

**Log in.** The login is interactive, so **Ask the person** to run it in their own terminal from
this repository (in Claude Code they can type `!` followed by the command):

```sh
docker compose -f docker/compose.yaml run --rm densemble login claude    # Claude engine
docker compose -f docker/compose.yaml run --rm densemble login copilot   # Copilot engine
```

Claude shows a link and asks for the code shown after signing in; Copilot shows a GitHub link
and a code. They finish in a browser. This login belongs to this Densemble only and does not touch
their own Copilot or Claude logins.

**Check.**

```sh
docker compose -f docker/compose.yaml run --rm densemble doctor
```

`doctor` checks only the engine the bot uses. Read every check. What must be ready:

- `bot:glim-bot` → `BOT_READY`;
- Claude engine: `claude-authentication` → `AUTHENTICATED` and `claude-models` → `MODELS_READY`;
- Copilot engine: `authentication` → `AUTHENTICATED` and `models` → `MODELS_READY`;
- with voice messages: `audio` → `MEDIA_AUDIO_READY`.

Without voice messages, `audio` → `MEDIA_AUDIO_MODEL_MISSING` is expected and makes `doctor` exit
with code 2; that alone is not a failure. With Copilot, `AGENT_MODEL_UNAVAILABLE` means the `model:` in
`WORKSPACES/NAME/agent/agents/glim/AGENT.md` is not in the person's plan: offer one of the available
models and change it with their "yes". With Claude, the model comes from `claudeCode.defaultModel`
in `config.json`.

**Start.**

```sh
docker compose -f docker/compose.yaml up -d
docker compose -f docker/compose.yaml logs --tail 50
```

Check: the container is running (`docker compose -f docker/compose.yaml ps`) and the log has no
error codes.

## 5. The edge of the table

**Ask the person** to write anything to the bot in Telegram, e.g. "Hi". Glim answers there and
starts the handover: how to address them, a short tour, and then it is ready to work.
If there are other people, tell the owner they can now write to the bot too: each gets their own
chat with Glim, who greets them the same way.

When they confirm the reply arrived, show the full circle and say goodbye in Glim's voice: the den
is theirs now, and from here on Glim lives in Telegram. Then give them the short list below.

- Stop: `docker compose -f docker/compose.yaml down`; start again: `… up -d`.
- Update: `git pull`, then `… build` and `… up -d`.
- The bot answers only while the computer is awake and Docker runs.
- Everything Densemble knows lives in `WORKSPACES/NAME`, as plain Markdown; its own state lives in
  `HOME_DIR`. Back up both; this repository can always be cloned again.

If they asked for a module at the start, continue with it now. Otherwise mention in one or two lines
that there are optional [modules](#modules), name the one or two that fit what they told you, and
leave the choice to them; "later" is a fine answer.

**Ask the person**, once, at the end (after any module they asked for): Densemble sends no usage
statistics, so its author learns that someone installed it only if they say so. If they like, they
can star <https://github.com/savavskoy/densemble_agents> or
[open an issue](https://github.com/savavskoy/densemble_agents/issues/new) saying what worked and
what broke. Both need a GitHub account and are public. It is entirely optional: "no" or silence is
fine, do not ask again. Never star or post on their behalf unless they ask; if they want help with
an issue, show them the text first and leave out tokens, IDs, names, paths and raw logs. The same
applies if the installation did not succeed: that report is the most useful one.

## Modules

Optional features, all part of this repository and already in the image. Each is off until it has an
entry under `modules` in `HOME_DIR/instance/config.json`.

| Module | What it gives the person | What it needs | In Docker |
|---|---|---|---|
| [`content`](#content-board-content) | a board in the browser from ideas to scheduled posts, shared with their agents | nothing extra | yes; one more compose file |
| [`social`](#social-networks-social) | agents preview, schedule and publish posts to Telegram channels, Threads, Instagram, LinkedIn | a bot or developer app for each network | Telegram: yes; the others need a login outside the container |
| [`recordings`](#recordings-recordings) | calls, lectures and meetings put into a folder become text, recognised locally | about 2 GB of disk for models, about 2.6 GB of free memory | yes, on the processor only |
| [`reels`](#reels-reels) | short vertical videos with subtitles, cut from their long ones | `recordings` | yes |
| [`video-editor`](#video-editor-video-editor) | the first rough cut of a talking-head video in their CapCut project | `recordings`, CapCut for desktop | not useful: CapCut's projects are on the Mac |
| [`git-sync`](#git-sync-git-sync) | a workspace kept in step with a GitHub repository | a repository, a deploy key | yes |

How they fit together: `reels` and `video-editor` do not work without `recordings`. `content` works alone; with
`social` it can publish the posts itself, with `reels` an agent can edit vertical videos on the board.

**Offer, don't install everything.** Name the modules that fit what the person told you, one line
each with what it costs them (accounts, disk, time), recommend at most one to start with, and wait
for a "yes". If they already asked for a module, do not ask again: turn it on.

The modules' status messages and the board's page are in Ukrainian for now; translate them for the
person when needed. Module docs are written for a native setup. In Docker read them like this:

| In the module docs | Here |
|---|---|
| `config.local.json`, `secrets.local.json` | `HOME_DIR/instance/config.json`, `HOME_DIR/instance/secrets.local.json` |
| `make restart` | steps 3–4 of [Turning a module on](#turning-a-module-on) |
| `make modules-status` | step 5 of [Turning a module on](#turning-a-module-on) |
| `models/<file>` or `./models/<file>` | `HOME_DIR/voice-models/<file>` on the computer, `/models/<file>` in the configuration |
| a path in the workspace | `/workspaces/NAME/…` in the configuration |

### Turning a module on

1. Do what the module's section below asks for first (folders, models, keys).
2. Merge its entry into `modules` in `HOME_DIR/instance/config.json` (create `"modules": {}` if there
   is none). Keep everything else in the file, including other modules. `agents` lists who may use
   the module: `["glim"]` unless the person has other agents. Check that the file is valid JSON.
3. Stop and check; `doctor` works only while the bot is stopped:

   ```sh
   docker compose -f docker/compose.yaml down
   docker compose -f docker/compose.yaml run --rm densemble doctor
   ```

   `module:<id>` → `MODULE_ENABLED`, and the module's own lines are ready (`git-sync:<id>` →
   `GIT_SYNC_SERVICE_NOT_RUNNING` is expected while the bot is stopped).
4. Start. **With the content board on, always use the second line**, here and for every later `up`;
   without its second file the board does not open in the browser:

   ```sh
   docker compose -f docker/compose.yaml up -d
   docker compose -f docker/compose.yaml -f docker/compose.content.yaml up -d
   ```

5. Check after about a minute:

   ```sh
   docker compose -f docker/compose.yaml exec densemble node /app/dist/main.js modules-status
   ```

   The module is `ready`. Otherwise the line names the cause and the fix.

To turn a module off, set `"enabled": false` in its entry and repeat steps 3–4; its data stays.

### Content board (`content`)

A board in the browser: ideas, drafts, posts in work, a planning queue, scheduled and published. The
person and their agents write and edit there together, and every post has its own chat with the agent.
This setup is for the owner alone, on this computer: the board is not reachable from other devices.

The entry; replace the time zone with the one from [step 3](#3-the-key):

```json
"content": {
  "agents": ["glim"],
  "settings": {
    "web": { "host": "0.0.0.0", "port": 4710, "publicUrl": "http://localhost:4710" },
    "timeZone": "Europe/Kyiv"
  }
}
```

Keep `web` exactly like this. `0.0.0.0` is inside the container only;
[docker/compose.content.yaml](docker/compose.content.yaml) publishes the port on this computer's
`127.0.0.1`, and the board answers only at the address in `publicUrl`.

Turn it on with **both** compose files (step 4 above). Check: `modules-status` shows `content` ready
and `curl -s -o /dev/null -w '%{http_code}\n' http://localhost:4710/` prints `200`.

**Ask the person** to write to Glim in their own Telegram chat: "Give me the link to the content
board", and to open it in a browser on this computer. The link carries a personal key: it is for them
only, so they should not forward it or paste it to you. The board starts empty; they can tell Glim
what they write about and where, e.g. "Set up a space for my blog, I post to Telegram and LinkedIn",
and he prepares it.

Say honestly what stays manual: without `social`, the person publishes each post by hand and marks it
published. Vertical videos (Shorts, Reels, TikTok) are always published by hand.

- Port 4710 is taken (`port is already allocated`): add `DENSEMBLE_CONTENT_PORT=4711` to `docker/.env`
  and set `publicUrl` to `http://localhost:4711`; `port` stays 4710.
- The page does not open: the last `up` missed the second compose file. An error with
  `CONTENT_DENIED`: the address differs from `publicUrl` (use `localhost`, not `127.0.0.1`), or the
  page was opened without the link from Glim.
- A board for a team, with Google sign-in, needs a server and a domain:
  [src/modules/content/DEPLOY.md](src/modules/content/DEPLOY.md).
- Everything else, including backups: [module README](src/modules/content/README.md).

### Social networks (`social`)

Agents check, preview, schedule and publish posts, on the board or straight from the chat. Tell the
person before they choose: every network needs its own access, and only the Telegram channel is quick.
Publishing has offline tests, but the module's README still lists acceptance on real accounts as open,
so start with a private test channel.

**Telegram channel.** **Ask the person** to create one more bot with @BotFather (as in
[step 2](#2-the-vestibule)), add it to their channel as an administrator who may post, and tell you
the channel's `@username` (or its numeric ID, `-100…`, for a private one). Add a placeholder to
`HOME_DIR/instance/secrets.local.json`, keeping what is already there, and ask them to paste the token
into the file:

```json
{ "modules": { "social": { "tg-main_bot_token": "PASTE_THE_TOKEN_HERE" } } }
```

The key is the account's `id` plus `_bot_token`. The entry:

```json
"social": {
  "agents": ["glim"],
  "settings": {
    "accounts": [
      { "id": "tg-main", "network": "telegram", "displayName": "My channel",
        "permittedAgents": ["glim"], "options": { "channel": "@my_channel" } }
    ],
    "timeZone": "Europe/Kyiv"
  }
}
```

Check: `modules-status` shows `social` ready; then the person asks Glim to check the social accounts
(`social_health`) and the channel is ready for publishing. This gives publishing; the channel's history
and statistics need a separate reader account
([setup](src/modules/social/INSTRUCTIONS.md#telegram)).

**Threads, Instagram, LinkedIn.** Each needs a developer app, and Threads and Instagram also a local
HTTPS certificate; photos and videos for these two go through Cloudflare R2 storage. The login does
not work inside the container: the secrets file is read-only there and the browser cannot reach the
login's local address. The person runs it in their own terminal on macOS or Linux with Node 24, from
this repository, after `npm ci` and `npm run build`, for example:

```sh
npm run social-setup -- linkedin <accountId> --port 8765 \
  --config "HOME_DIR/instance/config.json" --secrets "HOME_DIR/instance/secrets.local.json"
```

Add the account to the entry first; restart (steps 3–4) after the login. Steps for each network:
[social → Setup](src/modules/social/INSTRUCTIONS.md#setup). Every setting:
[module README](src/modules/social/README.md).

### Recordings (`recordings`)

Audio and video files put into one folder of the workspace get a text file next to them, with
timecodes and speakers. Nothing is sent anywhere. In Docker it runs on the processor only, so a long
recording takes a while.

1. Create the folder: `mkdir -p "WORKSPACES/NAME/raw/recordings"`.
2. Download the two speech models (about 1.6 GB) and the speaker models (about 32 MB) with the commands
   from the user guide, [Set up](docs/user-guide/recordings.md#set-up-once) and
   [Speakers](docs/user-guide/recordings.md#speakers), into `HOME_DIR/voice-models/` instead of
   `models/`. The small voice-message model is not used here.
3. Transcription needs about 2.6 GB of free memory; in Docker Desktop check the limit in
   Settings → Resources.

```json
"recordings": {
  "agents": ["glim"],
  "settings": {
    "path": "/workspaces/NAME/raw/recordings",
    "modelPath": "/models/ggml-large-v3-turbo.bin",
    "vadModelPath": "/models/ggml-silero-v5.1.2.bin",
    "speakers": {
      "segmentationModelPath": "/models/speaker-segmentation.onnx",
      "embeddingModelPath": "/models/speaker-embedding.onnx"
    }
  }
}
```

Without the speaker models use `"speakers": { "enabled": false }`; the text is the same, without
names. Check: `doctor` shows the `recordings-…` lines ready; then the person puts a short recording
into the folder, and a `.txt` appears next to it some minutes later. Everyday use and all settings:
[user guide](docs/user-guide/recordings.md).

### Reels (`reels`)

The person sends Glim a YouTube link or names a video file in the workspace; he prepares a
transcript, they agree on the moments, and he cuts vertical videos with subtitles. Only for the owner. Turn on
[`recordings`](#recordings-recordings) first and see it ready. Videos take disk space while they are
being worked on.

```json
"reels": { "agents": ["glim"], "settings": { "folder": "/workspaces/NAME/raw/reels" } }
```

The folder is created at start. Check: `doctor` shows `reels-yt-dlp` → `REELS_YTDLP_READY`. When
YouTube starts refusing downloads, update yt-dlp as in
[platforms → Recordings and reels in Docker](docs/platforms.md#recordings-and-reels-in-docker).
Finished videos arrive in the chat; nothing is published. Details:
[module README](src/modules/reels/README.md).

### Video editor (`video-editor`)

The person puts recorded clips on the timeline of a CapCut project and asks Glim to rough-cut it; he removes failed takes and
long pauses, and they finish the video in CapCut. Only for the owner. Turn on [`recordings`](#recordings-recordings)
first and see it ready. CapCut must be closed while the project is written.

```json
"video-editor": { "agents": ["glim"], "settings": { "capcut": { "projects": "/Users/NAME/Movies/CapCut/User Data/Projects/com.lveditor.draft" } } }
```

Videos outside the workspace and CapCut's folder need their folder in `sourceRoots`. Check: `doctor` shows
`VIDEO_EDITOR_CAPCUT_READY` and `VIDEO_EDITOR_PYTHON_READY`. The project's timeline is saved before the first cut.
Details: [module README](src/modules/video-editor/README.md).

### Git sync (`git-sync`)

Commits what agents change in a workspace, pulls people's changes and pushes, without ever forcing.
Useful when several people edit the same knowledge on GitHub. Warn the person: everything in the
folder except files that look like secrets reaches everyone who can read the repository, so it is not
for personal notes.

It needs admin rights on the repository, a deploy key and a protected branch (for private
repositories GitHub offers that only on paid plans). Follow the
[user guide](docs/user-guide/git-sync.md#set-up-once) with these differences for Docker:

- the synced folder is a subfolder of `WORKSPACES`: either empty, or already a clone of that repository
  on that branch. Glim's own workspace must be a clone before the start, because agents are read from it;
- the key lives in `HOME_DIR/instance/state/keys/` (`chmod 700` the folder, `chmod 600` the key);
  `keyPath` is `/state/keys/<file>`;
- the workspace must be listed in `workspaces`, and its `id` there is the key in the settings. For a
  person alone: `{ "id": "NAME", "name": "<workspace name>", "access": "private",
  "ownerUserId": <ownerId>, "path": "/workspaces/NAME", "agentIds": ["glim"] }`.

```json
"git-sync": {
  "agents": ["glim"],
  "settings": {
    "workspaces": {
      "NAME": { "repository": "git@github.com:OWNER/REPO.git", "branch": "main", "keyPath": "/state/keys/NAME" }
    }
  }
}
```

Check: `modules-status` shows `git-sync` ready, and a file changed on GitHub appears in the folder
within five minutes. Problems and codes: [module README](src/modules/git-sync/README.md).


## Adding voice messages later

If the person declined voice messages or the download failed, and later wants them: download the
model with the command from [step 1](#1-the-path-to-the-door), then stop, check and start as in
[Turning a module on](#turning-a-module-on), steps 3–4: `audio` → `MEDIA_AUDIO_READY`.
Speech is recognised inside the container; the audio itself is not sent anywhere.

## Adding people later

Densemble ignores anyone who is not in its configuration. To add someone, with the owner: get the
person's name and numeric Telegram ID (as in [step 3](#3-the-key)), add them to `users`, add their
private binding and their ID to the shared workspace's `memberUserIds` in
`HOME_DIR/instance/config.json` (create the shared workspace entry as in step 3 if it is the first
other person), then `docker compose -f docker/compose.yaml restart`. They can write to the bot.

## When something fails

| Symptom | What to do |
|---|---|
| `set DENSEMBLE_INSTANCE` (or another variable) | `docker/.env` is missing or not in `docker/` |
| `config.json` is a directory | Docker created it because the file was missing: remove the empty directory, write the file, retry |
| `401 Unauthorized` from Telegram | token wrong or still the placeholder; ask the person to paste it again |
| `WEBHOOK_CONFLICT` | the bot has a webhook from elsewhere; the person decides whether to remove it (`deleteWebhook`) |
| `CLAUDE_LOGIN_REQUIRED` / `SERVICE_LOGIN_REQUIRED` | the Claude / Copilot login did not finish; run it again |
| `AGENT_MODEL_UNAVAILABLE` (Copilot) | change `model:` in Glim's `AGENT.md` to an available model |
| A config error code (e.g. `CANONICAL_WITHOUT_LAUNCHER`, `BINDING_…`) | look the code up in [docs/contracts.md](docs/contracts.md) and fix `config.json` or the workspace |
| `SERVICE_ALREADY_RUNNING` from `doctor` or `login` | the bot is running: `down` first, `up -d` afterwards |
| A module is `unavailable` or `failed` | `modules-status` ([Turning a module on](#turning-a-module-on), step 5) prints the cause and the fix |
| The content board does not open | see the end of [Content board](#content-board-content) |
| No reply in Telegram | `logs`: is the container running? is `chatId` the person's numeric ID? |

More detail: [platforms and Docker](docs/platforms.md).
