# Native setup and operation

How to build, configure and run Densemble directly on Apple Silicon macOS or Linux, and how its
optional parts work. Most people should install with Docker instead: see [INSTALL.md](../INSTALL.md)
and [platforms and Docker](platforms.md). The big picture: [what Densemble does](overview.md) and
[how it is built](concepts.md).

Densemble is a local Telegram interface to managed Copilot, Claude Code and Cursor agent runtimes. The
service owner can configure additional users for private chats and grant them access to personal
or shared knowledge workspaces. One bot per persona, one binding per group/topic, and separate
conversation histories. TypeScript/Node, grammY, SQLite and the Copilot SDK form a modular
monolith; there is no HTTP server or hosted control plane. Nothing installs a LaunchAgent,
creates bots, downloads a speech model, or changes external task services automatically.
Verification state: [acceptance](acceptance.md).

## Development

Use Node.js 24 LTS (the exact version is in `.nvmrc`) and npm 11. Dependency
versions are pinned in `package.json` and `package-lock.json`.

```sh
nvm install
nvm use
npm ci
npm run typecheck
npm test
npm run build
```

`nvm` is optional; any Node version manager can select the version in `.nvmrc`.
The build emits application code to `dist/`; it does not emit tests. `npm test`
runs offline tests, checks dependency imports and the native SQLite binding,
and verifies explicit startup failure. Gate-helper tests include controlled local
Node subprocesses, not model sessions. Tests do not contact Telegram or Copilot.
Source and tests use strict typechecking. `skipLibCheck` excludes dependency
declaration files because the pinned SDK/JSON-RPC and grammY declarations have
upstream compatibility errors; it does not establish SDK runtime compatibility.
If a prebuilt SQLite binary is unavailable, installation requires native build
tools (on macOS, Xcode Command Line Tools and a supported Python installation).

After building, `npm start` starts the foreground service with
`config.local.json`. A missing or invalid configuration fails explicitly.
Use Node 24 for every command, including native SQLite tests.

## Configuration and privacy

Copy [`config.example.json`](../config.example.json) to ignored `config.local.json`
and replace its synthetic paths, owner/chat IDs, persona and secret references.
Create the configured data/home directories yourself with private permissions:

```sh
mkdir -p data runtime/copilot
chmod 700 data runtime/copilot
```

Configuration is strict; unknown fields, conflicting bindings, duplicate bot
identities, non-invocable workers as bots, unsafe paths and unresolved secrets
are errors. Existing configurations without `users` and `workspaces` remain
owner-only. Detailed schema and lifecycle rules: [contracts](contracts.md).

Keep actual configuration in an ignored `config.local.json`. Reference an
existing external `secrets.local.json` using `secretsPath`; bot entries reference
secret keys, never token values. Do not copy credentials, private agent
instructions, knowledge files, or personal documents into this repository.
The configured agent workspace must remain separate from this service's code.
A knowledge workspace may use exactly the same directory as the agent workspace,
so one root can hold both knowledge and agent instructions; every member of such
a shared workspace can read and change those instructions. Ancestor/descendant
overlaps with the agent workspace remain rejected.

Local configuration, credentials, dependency caches, runtime data, attachments,
database files, logs, and scratch files are ignored. Use `data/`, `runtime/`,
`logs/`, and `.cache/` for local artifacts. Ignore rules are only an accidental
commit safeguard, not access control; review staged changes before committing.

## Foreground setup

1. Complete the service-only [OAuth login](#manual-oauth-login-for-the-service-only-home). Densemble uses its own Copilot
   home; it does not import interactive CLI sessions or global MCP configuration.
2. Create a bot for each desired persona through BotFather. Store its token only
   in the existing external canonical `secrets.local.json`; set `tokenRef` to
   that key. Never paste tokens into command-line arguments, commits or logs.
3. Set your numeric Telegram `ownerId`, the optional `ownerName` agents use to
   address you, and explicit `bindings`. To add a person,
   add their numeric Telegram ID to `users`, grant only the required bot IDs in
   `allowedBotIds`, and add a private binding using that person's ID as `chatId`.
   Send `/start` to the bot from each account. Groups use a negative chat ID;
   forum bindings require the exact topic ID. Unconfigured users and unbound
   chats are ignored before LLM or media processing.
   Each configured workspace path must already be an existing local directory;
   it need not be a Git repository. Densemble does not initialize Git, configure
   remotes, create commits, push changes or synchronize workspace contents.
4. For groups, disable BotFather privacy mode or grant the necessary bot rights,
   then verify reception with a real ordinary message without `@`. Membership
   alone does not establish the binding. Existing webhooks cause an explicit
   conflict; the service never deletes them automatically.
5. Declare MCP as `"none"` or explicitly allowlist servers/tools and secret
   references. IDE-only tools are not available from a background service.

```sh
npm run build
node dist/main.js doctor --config config.local.json
npm start -- --config config.local.json
```

Doctor performs bounded, read-only SDK auth/model and Bot API identity/webhook
checks, plus local audio prerequisites. It does not infer, send Telegram
messages, poll updates or invoke MCP tools. Exit 2 means prerequisites or actual
MCP acceptance remain incomplete. Audio is optional for starting text service:
missing ASR prerequisites produce an explicit voice error, never cloud fallback.

Commands in Telegram: `/help`, `/status`, `/model`, `/new`, `/sessions`,
`/workspace`, `/stop`, `/proactive`. `/workspace` lists only the current user's
authorized knowledge workspaces; `/workspace <id>` switches to a new session
without carrying prior conversation history across workspaces. When a user has
multiple workspaces, a new conversation starts in an empty lobby until one is
selected. Repository synchronization is not part of this feature. The bot
registers its command menu at startup so Telegram suggests commands when
you type `/`. New runs do not post an automatic Stop button; send `/stop` to stop.
Clarifications are ordinary text messages: the agent asks one question at a time,
ends its turn, and waits for your normal reply. No form, inline choices, or reply
to a specific message is required. Manual permissions and session/model controls
still use scoped, expiring buttons. This service has only a Telegram front-end;
desktop Copilot CLI forms are unaffected.
`/new` retains old history; deletion needs confirmation. `/stop` is scoped to
the current bot/chat/topic and does not undo external actions. An unknown
external-action or Telegram-send outcome is reported as uncertain, not retried
as a new agent task. `/status` provides explicit delivery-retry controls with
duplicate warnings. After restart, queued input requires an explicit decision;
interrupted actions and stale permissions are never automatically replayed.

### Autopilot

**Autopilot is the default for every agent**, including existing configurations
that omit `permissionMode`. It approves ordinary tool actions automatically for
the authenticated owner's live managed runs. This includes file reads/writes,
shell/network/MCP actions and explicit file exports: use trusted agents and
workspaces. Set `"permissionMode": "manual"` in `config.local.json` to require
per-action confirmation instead, or `"autopilot"` to select the default explicitly.
Restart the service after changing this setting. Agent clarification questions
still wait for your ordinary chat reply, not a structured form.

Autopilot does not bypass managed policy, enable undeclared MCP servers, allow
detached processes or revive stopped/stale runs. `/stop` retains its normal
scope and process cleanup; it cannot undo actions already taken.
Quoted URL query-string ampersands are treated as data, not background shell
operators, so ordinary Trello requests are not rejected as detached work.

SIGINT/SIGTERM stop polling/media/runtime work before closing SQLite and releasing
the OS process lock. If pending work cannot be confirmed stopped, shutdown reports
failure and retains database/process ownership rather than allowing a second
instance to race it. A second service/doctor/backup process fails fast. After a
crash, owned runtimes are reconciled before database recovery. The service is
unavailable while the Mac sleeps; reconnect cannot recover messages older than
Telegram's update-retention window.

### Proactivity

Each persona agent can schedule its own one-off reminders, recurring check-ins
and silent checks (via the `densemble_manage_proactivity` tool) within its own
chat/scope; it can only see and manage its own items. A background scheduler
(polling every 30s, no cron/timezone dependency beyond `Intl`) fires due items
through the normal inbox/run/outbox pipeline, so replies, `/stop`, and
restart-recovery all work exactly as for an ordinary Telegram message. A firing
never interleaves into an already-running turn; it waits and retries on the next
poll. Multiple items due for the same chat are batched into a single message
instead of one ping per item. Silent checks reply with nothing when there is
nothing worth reporting.

Configure `quietHours` (default `01:00`–`09:30`, `Europe/Kyiv`) and `proactivity`
guardrails (`minIntervalMs`, default 30 minutes; `maxActiveItemsPerAgent`, default
20) in `config.local.json` — see [`config.example.json`](../config.example.json).
No proactive message is sent during quiet hours; accumulated items fire once,
batched, right after the window ends or on restart.

The owner oversees and overrides proactivity per chat with `/proactive`:
`/proactive` or `/proactive list` shows that agent's active/paused items and
next due times; `/proactive pause [id]` / `/proactive resume [id]` / `/proactive
cancel <id>` act on one item, or on the whole agent's proactivity when no id is
given. Resuming a paused agent drops anything missed during the pause instead of
firing a catch-up batch.

## Engines: Claude Code, Copilot and Cursor

Every bot runs on **Claude Code**, using your Claude subscription, unless its entry
says `"engine": "copilot"` (GitHub Copilot) or `"engine": "cursor"` (Cursor). The
three engines run side by side in one service, and one persona may be served by a
bot of each engine at the same time. The engine is chosen only in
`config.local.json` and takes effect on restart; it cannot be switched from Telegram.

```json
"claudeCode": { "homePath": "./runtime/claude", "defaultModel": "claude-sonnet-5-5" },
"cursor": { "homePath": "./runtime/cursor", "defaultModel": "composer-2.5" },
"bots": [
  { "id": "alfred-bot", "agentId": "alfred", "tokenRef": "telegram.alfred",
    "model": "claude-opus-5-5" },
  { "id": "alfred-copilot-bot", "agentId": "alfred", "tokenRef": "telegram.alfred_copilot",
    "engine": "copilot" },
  { "id": "alfred-cursor-bot", "agentId": "alfred", "tokenRef": "telegram.alfred_cursor",
    "engine": "cursor" }
]
```

`cursor.defaultModel` and a Cursor bot's `model` must be an id or alias the logged-in
account lists. The string above is a shape example; `make doctor` checks the real
catalog and never substitutes another model. Omit the `cursor` block entirely when
no bot uses it.

For Claude Code bots `model` is optional and falls back to `claudeCode.defaultModel`.
An agent's own `model:` (launcher or `AGENT.md` frontmatter) is its Copilot model.
A Cursor bot uses `bots[].model` or `cursor.defaultModel`, not that persona model.
`doctor` checks only the engines your bots use. `claudeCode.homePath` is the
service-owned `CLAUDE_CONFIG_DIR`. It must be a private directory separate from
`~/.claude`, the Copilot home, the Cursor home, data, workspaces and secrets.

One-time setup (pinned `@anthropic-ai/claude-agent-sdk@0.3.305`, which bundles
Claude Code **2.1.305**; no global `claude` is used):

```sh
npm ci
make claude-login        # browser login into claudeCode.homePath only
make doctor              # claude-runtime / claude-authentication / claude-models
```

`make claude-login` (= `node dist/main.js login claude`; stop the service first,
it takes the instance lock) runs the pinned binary with a clean environment and
`CLAUDE_CONFIG_DIR` set to the service home. Your interactive Claude Code login,
settings and history are not touched, and no API key or token is written to
`secrets.local.json`. Subscription usage limits are shared with your
interactive use. With `claudeCode.oauthTokenSecret` it runs `claude setup-token`
instead and prints a one-year token for `secrets.local.json`; alerts and the
Telegram login button are described in [Claude login](features/claude-login.md).

Claude Code sessions use the same persona (`AGENT.md`), workspace `AGENTS.md`,
skills of the session's workspace and the workspaces it links, for everyone
in it (one generated private plugin of symlinks per workspace; a linked
workspace's skills are named `densemble-<id>:<skill>`, so names never clash;
Densemble's own skills for reminders and file export are `densemble-core:<skill>`),
team personas, MCP allowlist, permission mode, `/stop`, `/model`, proactivity
and file export as Copilot sessions. They load no user/project/local Claude
settings, hooks, CLAUDE.md, memories, bundled skills or plugins of their own.
Built-in subagents, `AskUserQuestion`, background Bash/agents, cron/wakeup tools
and sandbox escalation are denied. Differences from Copilot:

- Messages sent while a Claude Code answer is running stay queued and run next,
  because mid-answer steering is not supported. The bot says so once per answer.
- A session keeps the engine it was created with. After an engine change, `/new`
  starts on the new engine; no context moves between engines.
- If Claude Code is missing, logged out or rate-limited, that bot replies with
  the cause and never falls back to Copilot; Copilot bots are unaffected.

Claude Code history lives in `<homePath>/projects/`. Deleting a session removes
only its own transcript. `backup` does not yet include Claude Code history.

## Cursor

Cursor is a third runtime behind the same engine router as Copilot and Claude Code
(`src/agents/cursor.ts`, `@cursor/sdk` 1.3.1). The service constructs it only when
the `cursor` block is present. A new session stores `engine: "cursor"` and keeps
that engine for its life; after you change the bot's engine, `/new` starts on the
new one and no context moves across. The router sends every call by the stored
engine, and the Cursor runtime refuses a Copilot or Claude session
(`SESSION_ENGINE_MISMATCH`).

One-time setup (no global `cursor` CLI is used):

```sh
mkdir -p runtime/cursor
chmod 700 runtime/cursor
npm ci
make cursor-login        # browser login into cursor.homePath only
make doctor              # cursor-authentication / cursor-models
```

Stop the service first: `make cursor-login` (`node dist/main.js login cursor`)
takes the instance lock. It calls the SDK login and writes the minted key to
`<cursor.homePath>/auth.json` under the name `densemble`. It does not read or
write `~/.cursor`, does not copy the key into `secrets.local.json`, and does not
honour `CURSOR_API_KEY`. Your interactive Cursor login stays separate. Subscription
limits are shared with that interactive use. `homePath` must already exist, be
private, and sit apart from the workspace, `~/.cursor`, `~/.claude`, the Copilot
home, the Claude home, data, the config file and secrets. `doctor` checks Cursor
only when a bot uses it: `cursor-authentication`, then `cursor-models`.

A turn goes through the same application pipeline as the other engines. Opening
the session calls `Agent.create`, or `Agent.resume` when the session already has
a local agent id and history is kept. Only ids shaped `agent-…` are accepted.
Cloud ids (`bc-…`) are refused (`UNOWNED_PROVIDER_SESSION`), so the workspace
stays on this machine. Densemble stores that local agent id as the provider
session id. The agent store is `<homePath>/agents/`.

The first message of a conversation carries the persona (`AGENT.md`), the
workspace `AGENTS.md`, the Telegram rules, linked workspaces, and the instructions
for file export, proactivity and module abilities. Later turns send only the new
user text. Other personas of the workspace are registered as Cursor subagents.
`askQuestion` is disabled: a clarifying question is an ordinary chat message, one
at a time. Photos (PNG, JPEG, WebP) are attached as images. `/model` changes the
model of the next send on the same agent; the catalog is cached for five minutes.
`/stop` cancels the run. An in-flight tool whose outcome is unknown is reported,
not replayed.

Project settings are not loaded (`settingSources` is empty), so a workspace
`.cursor/hooks.json` or project MCP cannot attach extra host tools. Agent retries
are off. Messages sent while an answer is running steer that answer, as on
Copilot, when the run accepts the steer. Otherwise the bot says the clarification
was not delivered and the text must be sent again after `/stop`.

The owner's runs leave the SDK sandbox off: they act with the owner's rights on
the machine, same as the other engines. A guest (anyone who is not the owner)
runs sandboxed, with the working directory set to their workspace and linked
workspaces passed as extra directories. One SDK limit applies to guests: if the
account that runs the service has `~/.cursor/sandbox.json` and that file is
anything other than `{ "type": "insecure_none" }`, the SDK would apply that
personal policy instead of the workspace sandbox. The guest session is then
refused (`CURSOR_SANDBOX_POLICY_CONFLICT`) until the file is removed or set to
`insecure_none`. A missing file is fine. The owner's unsandboxed runs are not
blocked by it.

MCP cannot be narrowed to the configured tool list: the SDK would expose every
tool of an allowlisted server. With `mcp.mode: "allowlist"` a Cursor session does
not start (`MCP_TOOL_ALLOWLIST_REQUIRED`). Use `"none"`, or run that bot on
Copilot or Claude Code. File export, proactivity and module abilities are
Densemble tools passed into the SDK directly; they are not MCP.

Two things the other engines wire up are absent here. Workspace skills
(`agent/skills`) are not mounted; a skill file is visible only if the agent
reads it in the workspace. `permissionMode` has no approval callback for Cursor's
own tools, so `manual` does not ask in Telegram before a shell command or a file
edit. Guests are limited by the sandbox above. Export, proactivity and module
abilities still pass through the application.

If Cursor is logged out, rate-limited or fails to start, that bot replies with
the cause (`CURSOR_LOGIN_REQUIRED`, `CURSOR_USAGE_LIMIT`,
`CURSOR_ENGINE_UNAVAILABLE`) and never falls back to another engine. Deleting a
session looks up the cwd stored for that agent id and deletes only that agent.
`persistSessions: false` never resumes: the next open deletes the previous local
agent and the conversation starts over. An empty history does the same cleanup
even when persistence is on. `backup` copies Copilot histories and service state,
not the Cursor agent store; copying `cursor.homePath` itself keeps the login and
the local agents.

## Local voice and media

Documents: text PDF, DOCX, UTF-8 TXT/Markdown/CSV. Photos are PNG/JPEG/WebP;
model vision capability is checked without silently switching models. Image-only
PDF, unsupported encodings, oversized or corrupt documents fail explicitly.
Incoming files are limited to 20 MB, exports to 50 MB. Export is an explicit
tool governed by the configured permission mode, not automatic sending of a
model-mentioned path.

Provision FFmpeg and whisper.cpp explicitly, and download a **multilingual
whisper.cpp GGML** model yourself (any size; not `.en` or Python `.pt`). Voice
messages keep the small model. Optional configuration, using your actual local
paths (`vocabulary` hints and a Silero `vadModelPath` are optional):

```json
"audio": {
  "ffmpegPath": "/opt/homebrew/bin/ffmpeg",
  "ffprobePath": "/opt/homebrew/bin/ffprobe",
  "whisperPath": "/opt/homebrew/bin/whisper-cli",
  "modelPath": "/absolute/path/to/ggml-small.bin",
  "language": "auto",
  "threads": 4,
  "vocabulary": ["НБУВ", "бібліотекознавство"]
}
```

No automatic install/download occurs. Maximum actual duration is 600 seconds;
voice stays local to ASR, then only the labelled transcript goes to the engine.
Raw voice/WAV are removed on success, failure and cancellation; inputs expire
after seven days unless retained for active work/delivery. See the
[media adapter](../src/media/README.md) and [Telegram adapter](../src/telegram/README.md).

## Modules

A **module** is an optional feature that plugs into the core without core edits:
one folder `src/modules/<id>/` with its own settings, health, owner docs and,
optionally, abilities (tools) for agents. Absent `modules` (or `{}`) means core
only. Modules: recording transcription (`recordings`) and reels (`reels`). Contract, folder layout and
rules for module authors: [`src/modules/README.md`](../src/modules/README.md);
config keys, health codes and files:
[contracts → Modules](contracts.md#modules).

```json
"coordinatorAgentId": "alfred",
"modules": {
  "recordings": {
    "enabled": true,
    "agents": ["alfred"],
    "settings": { "path": "/absolute/path/to/workspace/raw/recordings",
                  "modelPath": "./models/ggml-large-v3-turbo.bin",
                  "vadModelPath": "./models/ggml-silero-v5.1.2.bin" }
  }
}
```

- **Enable / disable** only in `config.local.json`, then `make restart`:
  `enabled` defaults to `true`; `"enabled": false` keeps the settings but loads,
  checks and runs nothing. No Telegram command or agent switches a module.
- **Settings** are validated by the module itself. Invalid settings, a missing
  prerequisite (e.g. a model file) or an unmet dependency make only that module
  `unavailable`; a crash in its background work makes only that module `failed`.
  Chat, voice and proactivity keep working.
- **Abilities and instructions:** `agents` lists the personas allowed to use the
  module's abilities (default none; an unknown persona is a config error). Those
  agents get the abilities plus the module's `INSTRUCTIONS.md` in their sessions,
  in owner sessions only. Every agent gets the read-only `densemble_state` ability
  and the core module instructions, so it can explain a module's state, cause
  and fix — but never changes anything itself.
- **Coordinator:** `coordinatorAgentId` (a persona with an owner private chat)
  tells the owner once in its chat when a module stops working and once when it
  recovers; quiet hours apply unless the cause is urgent. Without it there are
  no module notices.
- **Status:** `make modules-status` (`modules-status [--json]`, lock-free) lists
  each module with enabled/state, cause, fix and its status line; the owner's
  `/status` in Telegram has a «Модулі» section; `make doctor` adds a
  `module:<id>` line (and the module's own checks only when it is enabled).

## Reels (optional)

The `reels` [module](#modules) (spec 006, requires `recordings`): allowed agents prepare a
YouTube video or a workspace video file (download + transcript with timecodes and speakers),
read its transcript and cut exactly the reels they are given into 9:16 videos with karaoke
subtitles and a title, delivered to the chat and saved under `<workspace>/raw/reels/`.
Settings, prerequisites (`brew install yt-dlp`) and files:
[`src/modules/reels/README.md`](../src/modules/reels/README.md); agent reference:
[`INSTRUCTIONS.md`](../src/modules/reels/INSTRUCTIONS.md); contract:
[contracts → Reels](contracts.md#reels). Modules talk back to the chat through
`ModuleContext.chat` ([contracts → Module chat](contracts.md#module-chat)).

## Recording transcription (optional)

The `recordings` [module](#modules). User-facing setup, everyday use and
troubleshooting: [user guide → Recording transcription](user-guide/recordings.md);
module settings, prerequisites and what it gives agents (`recordings_status`):
[`src/modules/recordings/README.md`](../src/modules/recordings/README.md).

Configure it under `modules.recordings.settings` (same fields and defaults as
before). The old top-level `recordings` block still works unchanged and is
reported as moved (`MODULE_SETTING_MOVED` in `make doctor` → `config-migration`
and in `make modules-status`); both at once is a config error
(`MODULE_SETTINGS_DUPLICATED`). Its data moved from `runtimeDataPath/recordings/`
to `runtimeDataPath/modules/recordings/` (renamed once at the first start).

Implementation: `src/modules/recordings/` (worker, filing, transcription, status,
notifications), started by the module host in
`src/service.ts` after media cleanup and stopped first on shutdown. Voice messages and recordings share one
`SpeechGate` (`src/media/speech-gate.ts`): a voice message SIGSTOPs the
recording's process group and SIGCONTs it afterwards (`src/media/process.ts`).
Model header checks and whisper.cpp arguments live in `src/media/whisper.ts`;
defaults (first pass, retry, silence detection) in `src/modules/recordings/settings.ts`,
silence detection in `src/modules/recordings/silence.ts`.
`recordings-status [--json]` (`make transcribe-status`) reads the worker's
heartbeat snapshot without the process lock; `doctor` adds the `recordings-*`
checks. The folder/file contract, the only allowed mutations, diagnostics and
failure reasons are specified in
[contracts → Recording transcription](contracts.md#recording-transcription).

## macOS background operation

The [Makefile](../Makefile) wraps the existing service and macOS commands. Run
`make` for the command list. It does not install or start anything by default.
Stop any existing foreground/`npm start` instance before the first background
launch; the service's process lock prevents two instances sharing its data.

```sh
make install              # build and install the LaunchAgent; does not start it
make start                # run in background, independent of this terminal
make status               # launchd state, not application readiness
make logs                 # follow both logs; Ctrl+C stops only the log viewer
make restart              # stop, rebuild/reinstall, then start
make stop                 # unload the background service
```

The installed LaunchAgent starts on login and restarts after a crash.
`make stop` unloads it for the current login session; the installed plist can
load again on the next login. Remove the installed plist after stopping if you
want to permanently remove login autostart.
`make restart` requires a currently loaded service; if it is stopped, use
`make install && make start`. These commands do not manage an independently
started `npm start` process. `/stop` in Telegram stops only the current agent
run, not the service.

For terminal-only operation use `make run` (Ctrl+C stops the service).
`make build`, `make typecheck`, `make test`, and `make doctor` wrap the development
commands; doctor requires the service to be stopped. Select a non-default
configuration with `make install CONFIG=/absolute/path/to/config.local.json`;
repeat the same `CONFIG=...` when reinstalling/restarting or using run/doctor.
Logs use the paths recorded in the installed plist. Install with a stable Node
24 executable, because its absolute path is saved in the LaunchAgent.

Generate a **user** LaunchAgent template after configuring and building:

```sh
node dist/main.js launchd --config config.local.json > "$HOME/Library/LaunchAgents/dev.densemble.agent.plist"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.densemble.agent.plist"
```

Create `~/Library/LaunchAgents` first if absent. Generation alone does not load
the service; `launchctl bootstrap` is an explicit operator action. The template
uses the exact Node executable selected for generation, so generate it with
stable Node 24, not a disposable npm-exec cache. Logs are beneath the configured
data directory. Stop before foreground startup or backup:

```sh
launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/dev.densemble.agent.plist"
```

Logs contain fixed codes and approved scalar metadata, not document content,
tokens, full tool arguments or raw upstream errors.

## Offline backup and restore

Stop the service first. A backup contains an online SQLite snapshot, retained
managed input/output files, generated run files and only `densemble-*` native
session histories. It excludes OAuth configuration/tokens, external workspace,
raw audio and interactive CLI history. Protect backups as private conversation
data; store them outside the code, workspace and configured data/home roots.

```sh
node dist/main.js backup --config config.local.json --target /private/backup-parent/new-snapshot
node dist/main.js restore --config config.local.json --target /private/backup-parent/new-snapshot
```

The parent directory must exist. Backup refuses an existing destination.
Restore requires empty application data and native history destinations, validates
the snapshot database, never overwrites existing state, and preserves service
OAuth configuration. Restore with the same workspace/scope configuration;
provision OAuth independently on a replacement machine. Restart recovery
invalidates old callbacks and marks interrupted work without replaying it.


## Owner-local module MCP

The running native service exposes enabled, ready modules to local MCP clients without
starting another service or scheduler. Configure your owner's local Claude session with
a stdio server declaration like this (replace the placeholder paths; use a Node 24 binary):

```json
{
  "mcpServers": {
    "densemble": {
      "command": "/absolute/path/to/node",
      "args": [
        "/absolute/path/to/Densemble/dist/main.js",
        "mcp",
        "--config",
        "/absolute/path/to/config.local.json"
      ]
    }
  }
}
```

Use the executable directly, **not `npm start`**, whose banner would corrupt MCP stdout.
The config must belong to the already-running instance. The bridge reads only its runtime
data location, and supports `--config` or `DENSEMBLE_CONFIG`; there is no separate token.
Both processes must run as the same OS user, with access to the private Unix socket.
This is owner access, bypassing Telegram agent allowlists; do not configure it in untrusted
agent sessions or forward the socket. Module-specific hard limits still apply.

`LOCAL_MCP_NOT_RUNNING` means the private endpoint is absent/unreachable;
`LOCAL_MCP_ACCESS_DENIED` means its ownership or permissions are unsafe;
`LOCAL_MCP_CONNECTION_FAILED` means an established/attempted connection failed.
Errors go to stderr, never protocol stdout. Reconnect after a service restart. Containers
need the client process in the same container/user namespace; host-to-container socket
forwarding and remote access are not provided. See the [complete contract](contracts.md#owner-local-mcp).

## Manual OAuth login for the service-only home

From the repository root, explicitly provision a private, non-symlinked
`runtime/copilot` and complete the browser login yourself:

```sh
mkdir -p runtime/copilot
chmod 700 runtime/copilot
make copilot-login        # = node dist/main.js login copilot --config config.local.json
```

Stop the background service first (`make stop`): the login takes the instance lock.
`login copilot` runs the pinned native CLI for this platform with a clean
environment (no `COPILOT_GITHUB_TOKEN`/`GH_TOKEN`/`GITHUB_TOKEN`) and
`COPILOT_HOME` set to `runtimeHomePath`; on Linux and in Docker it uses the
device-code flow.

Do not point this directory (or any ancestor) at a symlink. Do not copy an
existing login, print/extract stored tokens, share OAuth codes, or use global
login/logout for this gate. The command is a **manual prerequisite**, never run
automatically by the gate. It uses the pinned native CLI and only its
service-specific Copilot home; the user's interactive `~/.copilot` stays untouched.

After completing login, with Node 24 active:

```sh
npm run sdk:gate -- --real --readiness --auth=service-login
```

The gate checks the service directory and every ancestor before allocating
run files, then again immediately before SDK startup. Missing paths report
`SERVICE_LOGIN_HOME_MISSING`, non-directories report
`SERVICE_LOGIN_HOME_NOT_DIRECTORY`, symlinks report
`SERVICE_LOGIN_HOME_SYMLINKED`, and unreadable paths report
`SERVICE_LOGIN_HOME_UNREADABLE`. No runtime is spawned on these failures.
Directory/config-file presence is **not** authentication evidence: only the real
`getAuthStatus()` RPC establishes readiness. No token values are read or copied
by the harness. The CLI/SDK uses its own supported auth discovery.

Normal cleanup, startup failure and emergency cleanup never remove or replace
the service home or login. Full behavior cleanup deletes **only the exact
gate session IDs registered by that execution**, normally through `deleteSession`;
after a forced runtime exit it can remove those exact session directories.
It never lists/deletes other sessions or sweeps the service home.
Treat the home as private service state, including any
SDK-generated files/logs, not a disposable run directory. Readiness performs
**zero model requests**; even authenticated readiness leaves the entire gate
**BLOCKED** because readiness is not behavior evidence.

