# Configuration and state contracts

The module boundary is ordinary TypeScript: [domain](../src/domain.ts) contains
service-owned values, [ports](../src/ports.ts) contains narrow interfaces.
SDK types belong in `agents`, Telegram types in `telegram`, SQL in `storage`.
None of these modules starts a runtime, polls Telegram, or performs media IO.

## Configuration

`loadConfig(configPath, { codeRoot? })` in `src/config/index.ts` loads an explicit
private JSON file. Copy `config.example.json` to ignored `config.local.json`,
replace **all** synthetic IDs/references, and provision directories before loading.
Relative paths resolve beside that configuration file, not beside the executable.
`codeRoot` defaults to the process working directory; bootstrap should supply it
explicitly if launched from elsewhere.

- `workspacePath` is the external agent workspace, never the service source tree.
  `agentDefinitionsPath` and the optional `agentLaunchersPath` must exist inside it.
- Skills belong to workspaces (spec 016): a session gets the skills in
  `<workspace>/agent/skills` of its own workspace and of every workspace it links
  (`linkedWorkspaceIds`), and no others. The set does not depend on who is talking:
  the owner and a member in the same workspace get the same skills. A link passes
  skills one way only, like files. A skill is a real subfolder with a regular
  `SKILL.md`; a linked (symlinked) skills folder, skill folder or `SKILL.md` is
  not followed. The set is read when a session opens, so a changed folder reaches
  the next session without a restart; open sessions keep theirs. A skill runs
  with the session's permissions only. A request for a skill the session does not
  have is denied (`TOOL_SKILL_UNAVAILABLE`). The deprecated `skillDirectories`
  still loads; only its main-workspace `agent/skills` entry has an effect, and
  `doctor` names every other entry (`SKILL_DIRECTORIES_IGNORED`). `doctor` lists
  each workspace's skills and their source (`skills:<workspace>`).
- Densemble's own skills ship in `src/skills` (`proactivity`, `file-export`): the
  instructions for its own tools. Every Claude Code and Copilot session gets them
  after its workspace skills, on any instance and with no configuration; in Claude
  Code they are `densemble-core:<skill>`. The workspace id `core` is reserved for them.
- `runtimeDataPath` (SQLite/media) and `runtimeHomePath` (service Copilot OAuth and
  history) must exist, be mutually disjoint, and not overlap the workspace or
  interactive CLI home. `interactiveHomePath` defaults to the user's `.copilot`.
  Symlink paths are rejected. Loading does not initialize OAuth or change files.
- `secretsPath` must explicitly reference an external `secrets.local.json`.
  Credentials are never migrated. `tokenForBot(id)` and `resolveSecret(ref)` are
  in-memory accessors; the returned configuration contains references, not values.
  Do not log their return values or transport exceptions containing credentials.
- Bots have unique IDs, persona bindings, and resolved Telegram token identities.
  Bindings require an explicit `kind` (`private`, `group`, `forum`) and `topicId`
  (`null` outside forums). A group/topic has exactly one consumer; different bots
  may independently bind the same private chat.
- `authorizeScope(config, candidate)` checks the numeric owner, bot sender flag,
  bot, chat, kind, and exact topic before any expensive or external operation.
  Legacy configurations without `users` remain restricted to `ownerId`. A
  configured `users` entry grants only its listed bots, and only a matching
  explicitly bound private chat; group and forum bindings remain owner-only.
- Optional `ownerName` (1–40 characters, no control characters, `:`, `[` or `]`)
  is how agents address the owner and the owner's default speaker label in
  transcripts; without it agents address "the service owner".
- Optional `users` entries contain `telegramUserId`, optional `displayName`, and
  a nonempty unique list of configured `allowedBotIds`. The owner is implicit
  and must not also appear in `users`.
- Optional `workspaces` entries contain a unique stable `id`, display `name`,
  `access` (`private` or `shared`), `ownerUserId`, optional
  `memberUserIds`, an existing local directory `path`, and permitted
  user-invocable `agentIds`. Every member must be the owner or a configured
  user. A private workspace contains only its owner. The workspace owner is
  implicitly a member; it is not automatically added to other workspaces.
  Workspace paths must be canonical, non-symlink, distinct and disjoint from
  service code, instructions, credentials and runtime paths. A directory does
  not need Git metadata and must not overlap another workspace entry.
- Optional `linkedWorkspaceIds` lists other configured workspaces whose folders
  sessions of this workspace may also use (unique, existing, not itself;
  otherwise `WORKSPACE_LINK_INVALID`). Linking does not make anyone a member of
  the linked workspace: the agent is told the linked names and paths, their
  paths are no longer forbidden by the lexical check, and Claude Code receives
  them as additional directories. Densemble cannot make a link read-only; mount
  the folder read-only (e.g. in Docker) when that matters.
- Each private user chat gets its own conversation scope. The owner starts in the
  service workspace, unless the bot's agent is defined outside it and the bot offers
  exactly one workspace: then the owner starts there. Another user with exactly
  one available workspace starts there. With multiple available workspaces,
  Densemble starts the conversation in an empty lobby that cannot be opened as
  a Copilot session; the user must select a workspace first. `/workspace` lists
  authorized IDs/names, while `/workspace <id>` selects one and creates a new
  session without transferring prior conversation context. Unknown or
  unauthorized IDs receive the same generic denial.
- A session's stored workspace path is checked against the user's current
  membership before opening it and before exporting a file. The service
  workspace remains the owner's default, not a fallback for other users.
  Non-owner Copilot sessions omit global MCP servers and receive a user instruction naming the person once per session from the
  configured `displayName` (neutral "a user" if absent). Tool requests that visibly refer to
  another configured workspace or use parent traversal, home-relative paths or
  `.git` are denied. This lexical check cannot reliably stop arbitrary absolute
  paths, shell indirection or every tool escape; it is not a security boundary
  for mutually untrusted users. The Mac's service account/administrator can
  access all local workspaces. Do not treat private workspace membership as
  OS-level confidentiality.
- A workspace path may equal the configured agent workspace exactly (explicit
  co-location of knowledge and agent instructions); any ancestor/descendant
  overlap with it, the code, runtime, config or secrets paths is rejected.
  Members of a co-located shared workspace can read and modify agent
  instructions.
- Git: Densemble initializes, commits or pushes nothing in a workspace unless the
  optional `git-sync` module is configured for it (see [Git sync](#git-sync)). The
  agent Git guard (same section) applies to every workspace.
- Optional `permissionMode` defaults to `"autopilot"` for all agents; `"manual"`
  explicitly enables per-action confirmation. Autopilot grants ordinary tool requests once without a Telegram
  approval prompt, including exports. Both modes require a matching live native
  session and a confirmed SDK connection, rechecking liveness after the check.
  Managed-policy approval requirements, sandbox escalation, detached processes
  and excluded tools remain denied. Questions are not auto-answered. This
  service-wide owner setting takes effect on restart, never via agent input.
- Optional `bots[].engine` is `"claude-code"` (default), `"copilot"` or `"cursor"`;
  optional `bots[].model` overrides the new-session model. A Claude Code bot
  (including one without `engine`) requires `claudeCode: { homePath, defaultModel }`.
  `homePath` is an existing private service-owned `CLAUDE_CONFIG_DIR`, disjoint from
  the workspace(s), `~/.claude`, the Copilot home, the Cursor home, data, config and
  secrets. Optional `persistSessions: false` stops Claude Code from keeping
  transcripts: a session remembers its conversation only while its process lives and
  starts over after a restart (no `SESSION_HISTORY_MISSING`). It is a deliberate privacy
  choice of some deployments (conversations must not sit on disk), not a misconfiguration:
  module conversations, whose process ends after every turn, stay whole because the module
  hands back its own history (`ConverseRequest.history`). A persona may be bound
  once per engine. `botEngine(config, botId)` resolves the effective engine.
- Optional `oauthTokenSecret` (in `claudeCode`) is a `secrets.local.json` reference to a
  long-lived `claude setup-token` token. It must resolve at load; it is read again each time a
  Claude Code process starts and passed only as `CLAUDE_CODE_OAUTH_TOKEN`, which then replaces the
  refreshing `<homePath>/.credentials.json`. A token minted from Telegram is kept in
  `<homePath>/densemble-oauth-token.json` and used only while the configured secret is unchanged.
- Optional `loginAlertUserIds` and `loginUserIds` (in `claudeCode`, each at most 20 distinct
  Telegram user IDs) name who, besides the owner, is alerted when the Claude login fails, and who
  may restore it with the «Увійти в Claude» button. Every listed user needs a private binding with
  a bot they may use (`CLAUDE_LOGIN_USER_UNREACHABLE`). Behaviour:
  [Claude login](features/claude-login.md).
- Optional `chromeAgents: ["<agentId>", …]` (in `claudeCode`) gives those agents Claude in
  Chrome (`--chrome`, tools `mcp__claude-in-chrome__*` plus `ToolSearch`) in **owner** sessions
  only — it drives the owner's real browser with his logins; members of shared workspaces
  never get it.
- A Cursor bot requires `cursor: { homePath, defaultModel }`. `homePath` is an
  existing private directory, disjoint from the workspace(s), `~/.cursor`,
  `~/.claude`, the Copilot home, the Claude home, data, config and secrets. The
  login key is read from `<homePath>/auth.json` (`FileCredentialStore`) and never
  from `CURSOR_API_KEY` or `secrets.local.json`. Optional `persistSessions: false`
  (the default is to persist) never calls `Agent.resume`: the next open deletes the
  previous local agent. An empty history does that cleanup even when persistence is
  on. `defaultModel` and `bots[].model`
  must be accepted by `Cursor.models.list` for that key; an unknown id is
  `MODEL_UNAVAILABLE`. With `mcp.mode: "allowlist"` open fails closed with
  `MCP_TOOL_ALLOWLIST_REQUIRED` because the SDK has no per-tool allowlist.
  `settingSources` is always empty. `sandboxOptions.enabled` is false for the owner
  and true for a guest. A guest open also reads the service user's
  `~/.cursor/sandbox.json`: a missing file or `{ "type": "insecure_none" }` is
  inactive; any other JSON, including a foreign shape, is
  `CURSOR_SANDBOX_POLICY_CONFLICT`. Local agent ids match `agent-…`. Cloud ids
  (`bc-…`) are `UNOWNED_PROVIDER_SESSION` or `CURSOR_ENGINE_UNAVAILABLE`.
  `permissionMode` is not applied to the SDK's own tools: there is no approval
  callback, so `manual` does not prompt before shell or file edits. Workspace
  skills are not mounted. Export, proactivity and module abilities are
  custom tools and still go through the application.
  With no per-call hook the Git guard cannot run, so an open whose workspace or linked
  folders overlap a synced Git root or `runtimeDataPath/modules` is
  `CURSOR_GIT_PROTECTION_UNSUPPORTED`; elsewhere an owner run is not sandboxed and can
  read the core secrets file.
- `discoverAgents(sources)` parses launcher YAML, checks metadata/canonical files
  and local Markdown links, and returns **all** agents. `userInvocable` governs bot
  bindings only. `infer` is independent and absent unless explicitly declared.
  `defaultModel` comes only from the launcher; the canonical prompt is a path
  reference. Runtime must read that source and register every discovered agent.
- A launcher is optional. An `agent/agents/<id>/AGENT.md` without one is
  **self-sufficient**: its own frontmatter carries the same metadata as a launcher
  (`name` equal to the folder, `description`, `model`, optional `user-invocable`,
  `infer`, `tools`), and the whole file is the canonical prompt. A folder with neither
  a launcher nor frontmatter fails with `CANONICAL_WITHOUT_LAUNCHER`; invalid
  frontmatter uses the launcher codes. When a launcher exists, it wins and the
  `AGENT.md` frontmatter is not read as metadata. Without `agentLaunchersPath`
  (and, for an `agentSource` workspace, without `.github/agents`) every agent is
  self-sufficient.
  Model availability must be checked by the runtime, without silent substitution.
- MCP must explicitly declare `mode: "none"` or `"allowlist"` with `servers`.
  A server has `name`, `type: "stdio" | "http"`, and a nonempty `tools` allowlist.
  Stdio supplies `command`, `args`, `env`, and optional workspace `cwd`; HTTP
  supplies `url` and `headers`. Environment/header values are `{ secretRef }`;
  arguments may be plain nonsecret strings or `{ secretRef }`. URL credentials
  and query strings are rejected. There is no implicit global or IDE-only MCP.
- Optional `audio` selects local FFmpeg/ffprobe/whisper.cpp executables, an
  explicitly provisioned multilingual whisper.cpp GGML model (any size, quantized
  allowed; `.en` rejected), `language` (`auto` by default, detected from speech
  when a VAD model is set), threads, bounded timeouts, `vocabulary` (≤ 100 hints,
  each 1–60 chars, joined ≤ 800 chars, passed as the Whisper prompt) and an
  optional `vadModelPath` (Silero GGML). Relative paths resolve beside the
  configuration file; bare executable names use PATH. Missing audio tools/model
  do not prevent text service startup, but voice fails explicitly. No automatic
  model download.
- Optional `coordinatorAgentId` and `modules`: see [Modules](#modules).
- Recording transcription is the `recordings` module: its settings live in
  `modules.recordings.settings` (absent → off). The legacy top-level `recordings`
  block is the same object and still accepted (see [Modules](#modules)). Required:
  `path` (existing non-symlink directory inside `workspacePath` or an
  owner-owned workspace, disjoint from code, runtime, interactive/Claude homes,
  configuration and secrets; else `RECORDINGS_PATH_OUTSIDE_WORKSPACE` /
  `UNSAFE_PATH_OVERLAP`), `modelPath`, `vadModelPath`. Optional: `language`,
  `threads` (1–8), `vocabulary` (overrides `audio.vocabulary`), `quietMinutes`
  (1–60, default 2), `pollIntervalMs` (30 000–300 000, default 60 000), `vad`
  (`threshold` 0.1–0.95, `minSpeechMs`/`minSilenceMs`/`padMs` 0–10 000; default
  0.35/250/500/200), `suppressNonSpeech` (default false), `maxContext` (−1…224,
  default 0), `retry` (`modelPath`, `vadThreshold`, `vadMinSpeechMs`,
  `suppressNonSpeech`, `maxContext`; each defaults to the first-pass value),
  `silence` (`thresholdDb` −120…−30, default −80; `minSeconds` 10–3 600, default 60)
  and `notifications` (default true). An unusable `retry.modelPath` is reported
  (`RECORDING_RETRY_MODEL_UNAVAILABLE`, doctor `recordings-retry-model`) and fails
  retries only (`MODEL_UNAVAILABLE`). Tool paths are shared with `audio`. An
  unusable model or path keeps the recordings module `unavailable` with that code
  (`RECORDING_MODEL_*`, `RECORDINGS_PATH_OUTSIDE_WORKSPACE`, …); the service still
  starts. Settings apply after a restart, to new transcriptions only.

`ConfigError.code` is a fixed diagnostic, never a serialized Zod/YAML error with
configuration values. Examples are deliberately not executable private settings.

## SQLite API

`openStore({ path })` in `src/storage/index.ts` opens an owned database, migrates
with `user_version`, enables WAL/foreign keys/FULL synchronization, and returns
`StateStore`. Parent directories must already exist. Files are private (0600);
database and sidecar symlinks are rejected. Tests use synthetic `.cache` fixtures.

Each mutating multi-row operation is a short immediate SQLite transaction.
No transaction encloses SDK, Telegram, filesystem deletion, or media processing.
The seven sub-ports are defined fully in `src/ports.ts`:

| Port | Methods |
|---|---|
| `sessions` | `conversation`, `create`, `current`, `get`, `list`, `activate`, `setProviderSessionId`, `requestModel`, `applyModel`, `clearPendingModel`, `delete` |
| `inbox` | `admit`, `recordControl`, `recordIgnored`, `acknowledge`, `offset`, `get`, `queued`, `reserve`, `attachToRun`, `cancelQueued` |
| `runs` | `active`, `get`, `isLive`, `markRunning`, `markWaiting`, `cancel`, `finish`, `complete` |
| `requests` | `create`, `get`, `pending`, `setPrompt`, `saveDraft`, `claim`, `resolve`, `cancel`, `invalidateRun`, `expire` |
| `outbox` | `enqueue`, `get`, `list`, `claim`, `settle`, `retry`, `discard`, `pinnedAttachmentIds` |
| `attachments` | `add`, `get`, `list`, `pin`, `unpin`, `expired`, `removeExpired` |
| `proactivity` | `create`, `get`, `listForScope`, `listDue`, `countActive`, `setStatus`, `reschedule`, `isAgentPaused`, `setAgentPaused`, `recordOccurrence`, `settleOccurrence`, `syntheticId` |

The store also exposes `recover`, `cleanup`, `backup`, and `close`.
All clocks are Unix milliseconds; methods with optional `now` default to
`Date.now()`. `retryAfter` is an **absolute** millisecond timestamp, not Telegram's
relative seconds. `StateError.code` signals guard/configuration errors.

### Admission and lifecycle

1. Normalize/authenticate ingress first. `Scope` is exactly
   `(ownerId, botId, chatId, topicId)`; absent topics are `null`, not `undefined`/0.
   Commands/callbacks take the priority control path, not agent input admission.
2. `sessions.create(scope, { agentId, workspace, model })` creates and selects a
   fresh session. Create/activate require no active run in that scope.
3. `inbox.admit(message, { sessionId, reserveRun?, albumDelayMs? })` atomically
   persists update/message dedup and logical input, optionally reserving its run.
   An active run leaves new input queued. Albums extend a quiet window (750 ms
   default), retain captions and group into one input. `reserve` enforces FIFO
   and readiness. Late parts return `disposition: "late-album"` without a turn.
4. Admission returns `{ accepted, disposition, input, run }`; duplicates may
   have `input: null` after explicit deletion. Update and message keys are
   independent; compact dedup/album tombstones survive deletion/cleanup.
5. A polling consumer must process each bot's updates in received order, durably
   record even ignored updates (`recordIgnored`), and only then call
   `acknowledge(botId, updateId)`. It refuses unknown updates and never regresses
   an offset. It cannot infer unseen gaps in Telegram's sparse update IDs.
6. `RunIdentity` contains scope, session, run, generation. Check `isLive` before
   effects and asynchronous continuations. `attachToRun(identity, inputId)` claims
   queued steering once for that generation; use it only when runtime steering
   is supported. Otherwise leave it queued and explain that to the user.
7. `cancel` immediately invalidates requests and queued steering but leaves the
   run `cancelling`. The application must actually stop media/runtime, then call
   `finish(..., "cancelled")`. Creating/switching sessions before that is refused.
8. On success use `runs.complete(identity, deliveries)` to atomically persist
   final outbox items and mark success. It rejects stale/cancelling generations.
   Terminal inputs' message bodies are removed, not retained as a second SDK
   transcript. Interrupted input bodies remain until explicit cleanup.
9. `requestModel` stores desired selection only. After runtime confirms a change
   at a no-active-run boundary, `applyModel(..., expectedModel)` uses compare-and-
   swap. A failed switch clears only the matching pending value. Provider session
   IDs are unique and immutable once assigned.

### Requests and delivery

`requests.create(identity, payload, { expiresAt })` generates a short opaque ID.
Production Telegram sessions never create question requests: `ask_user` is absent
from the tool allowlist and explicitly excluded, with neither `onUserInputRequest`
nor `onElicitationRequest` registered and no `askUserVariant`. The pinned SDK
1.0.16 maps absent handlers to `requestUserInput: false` and
`requestElicitation: false`; exclusions take precedence over the allowlist.
Both create and resume append a system instruction to ask one plain-text question,
end the turn, and wait for an ordinary reply. No desktop CLI settings are changed.

Permissions still carry a concrete action/parameters and use the existing
approve-once/reject buttons in manual mode. Redact secret parameters before
presentation. Legacy question payloads, `saveDraft`, rendering, and validation
remain for persisted-record compatibility and to avoid changing the shared
permission/storage lifecycle in this patch; the runtime schema converters were
removed. Compatibility tests do not enable forms in production.
`claim` checks scope/session/run/generation, live status, expiry and the complete
answer in one transaction; only the first valid response wins. Call runtime once,
then `resolve`. Do not store executable SDK callbacks in SQLite.

`outbox.enqueue` deduplicates by scope + delivery key; reusing a key with different
identity/content is rejected. Persist before `claim`; claimed items become
`sending`, increment a monotonic attempt number, and must be settled with that
attempt. Network ambiguity is `uncertain`, never `sent` or an automatic retry.
Known retryable failures use `retryAfter`; `claim` enforces bounded attempts
(default five) and optional bot filtering. Explicit user retry of uncertainty
requires `retry(..., { allowUncertain: true })` after warning about duplicates.
Manual retry opens a fresh bounded budget without resetting attempt identity.
Rate-limit waiting and HTML/chunk formatting belong in the delivery adapter.

### Recovery, retention and deletion

Call `recover()` **once at startup after acquiring the service process lock**:
active runs become `interrupted`, all live requests become invalidated, and
`sending` deliveries become `uncertain`. Abandoned processing pins are removed;
durable outbox attachment links remain. Queued inputs are returned intact.
Never auto-replay interrupted runs or reconstruct SDK callbacks from stored rows.
The application decides when retained queued work may resume.

Attachments store only managed **relative** paths, never arbitrary workspace
paths. Input expiry defaults to seven days and cannot exceed that interval;
audio defaults to immediate expiry and must be pinned while actively processed.
Output expiry is caller-controlled. Processing pins and nonterminal outbox links
block expiration. Uncertain deliveries retain pins until resolved/discarded.
`removeExpired` rechecks pins transactionally and returns the owned artifact for
the media adapter's bounded, realpath-checked deletion.

`sessions.delete` requires the exact scope and no live run, sending delivery or
processing pin. It deletes only service rows and returns
`{ sessionId, providerSessionId, artifacts }`, **never a workspace deletion path**.
The caller must have explicit confirmation, delete only that provider session
via the service runtime, and remove only returned managed artifacts. The media
adapter must clean orphan owned files if interrupted between row/file deletion.
`cleanup({ before })` removes old terminal request/outbox payloads and processed
inbox bodies; it does not delete native history, attachments or user files.
`backup(destination)` uses SQLite's online backup API, exclusively creates a private
0600 destination before copying, removes its owned incomplete destination on failure, refuses an existing target,
and does not copy a live database/WAL with raw filesystem operations.

## Modules

Optional features in `src/modules/<id>/` behind one contract (`src/modules/contract.ts`);
module authors: [`src/modules/README.md`](../src/modules/README.md).

### Configuration

```json
"coordinatorAgentId": "alfred",
"modules": { "<id>": { "enabled": true, "agents": ["alfred"], "settings": { } } }
```

- `modules` is an optional record keyed by module id (`^[a-z][a-z0-9-]{0,31}$`, else
  `MODULE_ID_INVALID`); absent or `{}` → core only. Each entry is strict: `enabled`
  (default `true`; `false` → nothing loaded, checked or run), `agents` (persona ids allowed to
  use the module's abilities, default `[]`; an unknown id → `MODULE_AGENT_UNKNOWN`) and
  `settings` (opaque to the core, validated by the module at start; relative paths resolve
  from the config file's directory) and `path` (optional, see "External modules").
- `coordinatorAgentId` (optional) must be a persona with an owner private binding, else
  `COORDINATOR_BINDING_MISSING`.
- Legacy top-level `recordings` = `modules.recordings` with `enabled: true`, `agents: []` and
  those settings; reported as `MODULE_SETTING_MOVED` (startup diagnostic, doctor
  `config-migration`, `modules-status`). Both at once → `MODULE_SETTINGS_DUPLICATED`.
- Config-load codes above stop the service as any `ConfigError`. Everything checked at module
  start (unknown id, invalid settings, `prepare` path codes, missing prerequisites) affects
  only that module. Changes take effect on `make restart`; nothing switches a module at runtime.

### Owner-local MCP

- The running service exposes ready module abilities on a private Unix-domain socket at
  `runtimeDataPath/modules/owner-mcp.sock` (socket mode `0600`; parent directory `0700`,
  owned by the service's OS user, no symlink ancestors). It removes its socket on graceful
  shutdown and replaces a stale socket only after confirming that no process is listening.
  Socket paths must fit within 100 UTF-8 bytes.
- `node dist/main.js mcp --config /absolute/config.local.json` bridges MCP stdio to that socket. Configure the
  owner's local Claude session to launch this command; the Densemble service must already be
  running. The bridge resolves only `runtimeDataPath` relative to the config file, without
  loading secrets, agents or modules. It does not start a second service, poll Telegram,
  run another scheduler, acquire the process lock or open another database.
- This endpoint is local-owner access: ability calls use `agentId: "owner-local"`, the configured
  owner id, and the owner's service workspace. The chat scope uses the owner's private binding
  (prefer the coordinator), never another user's binding. If no owner-private binding exists,
  chat operations still fail their usual live-scope checks. Clients cannot supply identity or
  workspace. Agent allowlists do not apply; module-level owner checks and hard limits still do.
  Only `ready` abilities are listed and calls go through the host's live readiness/input checks.
- Trust boundary: the local OS account, **not** a Telegram login or MCP client name. Any process
  with that account's privileges can invoke these owner abilities. Do not share the account,
  forward the socket, or expose this command to untrusted managed agents. The proxy also checks
  endpoint ownership and private modes before connecting; it refuses symlinks/non-sockets.
- The dependency-free Node transport implements MCP `initialize`, `ping`, `tools/list`,
  `tools/call`, and cancellation notifications. Messages are newline-delimited UTF-8 JSON-RPC.
  Supported protocol versions: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`;
  an unsupported version negotiates `2025-11-25`. No resources/prompts/tasks are advertised.
  Tool schemas describe **inputs** (including optional defaults), not transformed outputs.
  Cancellation signals reach the module; modules must cooperate, and completed external effects
  cannot be undone. Client EOF drains pending replies; service shutdown aborts active calls.
- Limits: 1 MiB per message, 64 active requests per connection and 64 connections. Oversized
  input or request overflow closes the connection; oversized output produces a fixed RPC error.
  Malformed requests and thrown module errors never echo request contents or exception text.
- No request or response is logged by the bridge. Invalid or unavailable module calls return
  fixed protocol errors/results; core adds no secrets. Modules remain responsible for keeping
  credentials out of their own results/instructions. Startup/connect failures use fixed
  `LOCAL_MCP_*` codes on stderr only. See [native client setup](native-setup.md#owner-local-module-mcp).

Transport/version decisions follow the MCP
[stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio)
and [lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)
contracts. This small tools-only adapter reuses the service's existing host; it does not
instantiate an MCP SDK or a second module host in the client process.

### External modules

- `modules.<id>.path` (absolute or relative to the config file's directory) makes the host
  import the module's built entry `<path>/dist/index.js`, else `<path>/index.js`, instead of
  `src/modules/<id>/index.js`; its `INSTRUCTIONS.md` is read from `<path>/`. The same checks
  apply: `module.id` equals the key and the definition has its shape.
- The path must be an existing directory reached without symlinks and must not overlap any
  service-owned root (`CoreOffer.managedRoots`: code root, config file, runtime data and home,
  Copilot/Claude homes, secrets file) nor any workspace (`ownerWorkspaces` and every configured
  workspace path): agents write there, and the module's code runs at the next restart. Anything wrong with it, including a folder that holds no
  valid module, makes only that module `unavailable` with `MODULE_PATH_INVALID` (Ukrainian
  cause and fix, as the other host codes). Without `path` an unknown id stays `MODULE_UNKNOWN`.
- `ModuleLoader` is `(id: string, path?: string) => Promise<ModuleDefinition | undefined>`; the
  host passes the canonical path. Tests inject a loader as before.

### Health

| State | Codes |
|---|---|
| `disabled` | `MODULE_DISABLED` |
| `unavailable` | `MODULE_UNKNOWN`, `MODULE_PATH_INVALID` (see "External modules"), `MODULE_PLATFORM_UNSUPPORTED` (module's `platforms` excludes this OS), `MODULE_SETTINGS_INVALID`, `MODULE_DEPENDENCY_UNAVAILABLE` (`detail` = dependency id), `MODULE_DEPENDENCY_CYCLE`, `MODULE_ABILITY_DUPLICATE`, `MODULE_ABILITY_INVALID`, `MODULE_INSTRUCTIONS_MISSING`, module codes (e.g. `RECORDING_MODEL_MISSING`, `RECORDINGS_PATH_OUTSIDE_WORKSPACE`) |
| `starting` | `MODULE_STARTING` |
| `ready` | `MODULE_READY` |
| `failed` | `MODULE_START_FAILED`, `MODULE_FAILED`, module codes from `ctx.fail` or a `ctx.run` rejection (e.g. `RECORDINGS_FOLDER_UNREADABLE`) |

- Modules start in dependency order (`requires`) after media cleanup and before the
  application; they stop first on shutdown, in reverse order, each bounded to 10 s
  (`MODULE_STOP_TIMEOUT` / `MODULE_STOP_FAILED`; shutdown then reports
  `MODULE_STOP_INCOMPLETE`).
- A module that leaves `ready` makes its dependents `unavailable`
  (`MODULE_DEPENDENCY_UNAVAILABLE`) until the next restart. `ctx.recovered()` returns a
  `failed` module to `ready`.
- Optional dependencies: `optionalRequires: ["<id>", …]` on the definition. Enabled, resolved
  optional modules start before the module; one that is missing, disabled, `unavailable` or
  `failed` never changes the module's health, and a later failure of it does not take the module
  down. `ctx.optional<T>(id)` returns that module's `provides` only while it is `ready` (and
  only for a declared id), else `undefined`; `ctx.require` stays for hard `requires`. Optional
  edges only order the start: all hard edges are honoured first, then an optional edge is used
  only if it closes no cycle with the edges already accepted (so which of several conflicting
  optional edges wins may depend on config order); a cycle of hard `requires` is still
  `MODULE_DEPENDENCY_CYCLE`.
- Every code has a Ukrainian `cause` and `fix` (host texts for `MODULE_*`, the module's
  `reasons` for its own). Codes are fixed strings; diagnostics carry the module id and state,
  never paths, content or secrets. Host diagnostics: the health codes above plus
  `MODULE_SETTINGS_ISSUES` (`count`), `MODULE_ABILITY_FAILED`, `MODULE_ABILITY_REFUSED`,
  `MODULE_STATE_WRITE_FAILED`, `MODULE_JOB_FAILED`, `MODULE_JOB_TIMEOUT`, `MODULE_JOB_DROPPED`,
  `MODULE_JOB_STORE_FAILED`, `MODULE_JOB_POLL_FAILED`.

### Files

```text
runtimeDataPath/modules/<id>/        module-private data (0700), created by the host
runtimeDataPath/modules/state.json   { version: 1, updatedAt, modules: ModuleStateReport[] }
runtimeDataPath/modules/notices.json { version: 1, modules: { <id>: { notified: <code> | "ok", pending?: { code, at } } } }
```

- `state.json` (0600, atomic) is written at start, on every health change and every 60 s;
  `modules-status [--json]` (`make modules-status`) reads it without the process lock and
  treats it as "service not running" when older than 3 minutes. A row: `id`, `version?`,
  `enabled`, `state`, `code`, `detail?`, `cause?`, `fix?`, `requires` (hard only),
  `optionalRequires` (absent in snapshots of an older service), `agents`, `status?`
  (one line from the module), `movedSettings?`.
- The owner's Telegram `/status` adds a «Модулі» section from the same rows. `doctor` adds
  `module:<id>` (`MODULE_DISABLED` ready for a disabled module, `MODULE_ENABLED` or the
  unavailable code otherwise), the module's own checks only when it is enabled and resolves,
  `config-migration` for moved settings and `MODULE_COORDINATOR_CONFIGURED|NOT_CONFIGURED`.

### Abilities and instructions

- Module abilities are static, named `<id>_<verb>` (never `densemble_*`), with a zod input.
  A session gets them only when the module is `ready`, the persona is in
  `modules.<id>.agents` and the session is the owner's; each call is checked again (live
  turn, ready, agent, owner: `MODULE_NOT_PERMITTED` / `MODULE_UNAVAILABLE`), the input is
  validated (`MODULE_INPUT_INVALID`) and a module error becomes `MODULE_FAILED`. Hard limits
  live in module code (`<ID>_NOT_ALLOWED`), not in instructions.
- Core ability `densemble_state` (every agent, every engine, read-only, input `{ module? }`):
  the owner gets `{ ok, modules: ModuleStateReport[], coordinator?, note }`, where `note`
  says modules change only in `config.local.json` + `make restart`; anyone else gets
  `{ ok: true, modules: [], note }`.
- Session instructions: the core `src/modules/INSTRUCTIONS.md` for every agent, plus each
  allowed module's `src/modules/<id>/INSTRUCTIONS.md` (one `## <ability>` section with
  Purpose, Inputs, Returns, Limits, Errors). Densemble never reads or writes the workspace
  for this.

### Module chat

- `ctx.chat` lets a module's background work answer the chat where one of its abilities was
  called (`AbilityCall.scope`): `send(scope, text, dedupKey)` (outbox text),
  `sendFile(scope, path, { caption?, dedupKey })` (a regular file inside the workspace of the
  scope's current session, copied by the media pipeline like `exportFile`, ≤ 50 MB, sent as a
  document) and `wake(scope, note, dedupKey)` (a synthetic inbound message
  `[Densemble module <id>] <note>` that runs as the agent's own turn; while a run is active,
  queued input waits or another control blocks the chat, the wake waits in memory and is
  admitted when the chat is idle — it is not kept across restarts).
- Every call rechecks that the scope is a configured binding of the owner whose bot's persona
  is in `modules.<id>.agents` and whose current session workspace is authorised; otherwise it
  returns `false` (`MODULE_CHAT_REFUSED`). A repeated `dedupKey` is a no-op (outbox key
  `module:<id>:<dedupKey>`; a wake's synthetic update id is derived from it). Before the
  application is ready, while stopping, after the module stops, or when the bridge throws
  (`MODULE_CHAT_FAILED`) it returns `false`.
- An ability called in a module's own conversation (below) gets that conversation's synthetic
  scope. `ctx.chat` calls on such a scope never reach Telegram: the host hands them to the
  owning module's `ModuleInstance.conversation` inbox (`wake`, `send`, `sendFile` with
  `{ key, agentId, workspace }`), once per `dedupKey` (kept in memory), when the
  conversation's agent is one of the caller's `modules.<id>.agents`; otherwise, or when the
  owning module has no inbox or is not ready, `false` (`MODULE_CHAT_REFUSED`). The `content`
  inbox runs a wake as the agent's own turn in the board chat (its current session), a post's
  chat or an idea, and shows texts and files there.

### Module conversations

- `ctx.agents.converse({ agentId, conversation, text, speaker, place }, signal?)` runs one turn of
  an agent in the module's own conversation, outside Telegram (spec 005 FR-027–FR-031). It never
  throws: `{ ok: true, text }` is the agent's answer; `{ ok: false, code }` is
  `MODULE_NOT_PERMITTED` (agent not in `modules.<id>.agents`), `MODULE_INPUT_INVALID` (key, empty
  or over 32,000 characters, speaker or place not one line), `MODULE_CONVERSATION_UNAVAILABLE`
  (not ready, stopping), `MODULE_CONVERSATION_TIMEOUT` (15 minutes), `MODULE_CONVERSATION_STOPPED`
  (the module, the caller's signal or the service stopped it) or an engine code. An optional third
  argument `onActivity(activity)` gets the turn's steps (`{ startedAt, steps: [{ label, state:
  running|done|failed, startedAt, endedAt? }] }`) each time a tool call of the main agent starts
  or ends; the `content` board shows them under «пише…» in its chats.
- Each (module, key, agent) has its own session, recorded in the state table
  `module_conversations`, with the owner, the agent's bot and a synthetic chat id
  (`-(8e15 + seq)`), so it never shares an engine slot, history, inbox or outbox with a Telegram
  chat. The workspace is the one a new owner's Telegram session of the agent's bot starts in (an
  agent from its own `agentSource` workspace works there, else the service workspace), so abilities
  guarded by workspace, such as `reels`, behave as in Telegram; a conversation recorded in another
  workspace moves there and starts a fresh engine session. A turn opens the engine and closes it
  after the answer; when the engine opens without the conversation's earlier turns
  (`open()` returns `resumed: false`, e.g. Claude Code with `persistSessions: false`), the turn's
  message is preceded by the module's `history` (oldest first, the newest that fit in 24,000
  characters), so the agent continues the conversation instead of starting over.
  The engine is fixed when the conversation is created, like a
  session, and the model is the bot's `model`, else the engine's default, until the module sets
  another.
- `ctx.agents.models(agentId, conversation)` (spec 005 FR-032) returns `{ ok: true, current,
  models: [{ id, name }] }`: `current` is the model of the next turn (before the first turn, the
  one it would start on); nothing is created or run. `ctx.agents.setModel(agentId, conversation,
  model)` (FR-033) records the model in `module_conversations.model`, creating the conversation
  if needed, after the key's running turn; the next turn opens the session on it with its history.
  Both return `{ ok: false, code }` with `MODULE_NOT_PERMITTED`, `MODULE_INPUT_INVALID`,
  `MODULE_CONVERSATION_UNAVAILABLE`, `MODEL_UNAVAILABLE` (not offered by the engine) or
  `MODEL_LIST_UNAVAILABLE` (the engine lists no models without a session: Copilot).
- A turn enters the workspace gate (`requester` is the speaker), opens the session with
  `conversation: { module, key, place }`, sends `<speaker>: <text>`, refuses every permission
  request, waits for the answer and disconnects. Turns of one key run in order; at most two run
  at once overall. The engine's service instructions say where the agent talks instead of
  Telegram. A module ability called from the turn receives `call.conversation` = the key; other
  modules' abilities do not.

### Module scheduler

- `ctx.schedule` keeps durable one-shot jobs of the module in the core state store (table
  `module_jobs`, primary key `(module_id, key)`, so a module only ever sees its own):
  `at(key, dueAt, payload: Json): void` (epoch ms; the same `key` replaces the job; key 1–200
  characters, `dueAt` a non-negative integer, payload JSON ≤ 64 KB, else
  `MODULE_JOB_INVALID`; `MODULE_SCHEDULER_UNAVAILABLE` where there is no state store),
  `cancel(key): boolean`, `list(): { key, dueAt, payload }[]`, `onDue(handler)` and
  `onMissed(handler)` (one handler each, a later call replaces it; register them in `start`).
  A handler receives `{ key, dueAt, payload }`. After the module stops, `at`/`cancel`/`list` do
  nothing.
- The host polls every 15 s (and once right after the modules start). The due jobs of a ready
  module are removed from the store in the same transaction that reads them, then the handler
  runs: a job fires at most once, a crash or a throwing handler (`MODULE_JOB_FAILED`) never
  repeats it. Handlers of one tick run one after another; one that has not settled after 60 s
  is abandoned (`MODULE_JOB_TIMEOUT`; it keeps running, its job is already gone). If the
  module stops mid-batch, the jobs not yet run are put back into the store (unless the module
  already scheduled that key again) and are handled after the next start. Stopping waits for a
  running handler only up to the stop timeout.
- Only the first poll after the service starts distinguishes missed jobs: one overdue by more
  than 120 s goes to `onMissed` (dropped when the module registered none: one
  `MODULE_JOB_DROPPED` per module per poll, with `count` = jobs dropped); every other due job
  goes to `onDue`. Register both handlers during `start()`: that poll runs right after all
  modules have started, so a job `at()` schedules during `start()` with a time more than 120 s
  in the past is delivered to `onMissed`, not `onDue`. Jobs of a module that is not ready, or has no
  `onDue`, stay in the store. Quiet hours do not apply. The poller stops with the host.
- Schema migration 5 adds `module_jobs`.

### Module secrets

- `core.secrets.get(name): string | undefined` returns a string from the root
  `secrets.local.json` under `modules.<moduleId>.<name>`; the host fixes the module id, so a
  module reads only its own keys, never other modules' or core secrets. `name` is
  `^[A-Za-z0-9_-]{1,64}$` (no dots). Absent, empty, non-string values, a bad name or an
  unreadable file give `undefined`; `prepare` and `doctor` get no secrets. The file is read on
  every call (a rotated value needs no restart). Values never appear in the state report,
  `densemble_state`, `state.json` or diagnostics; a module must not log them either. Read-only:
  there is no setter.
- The secrets file is always registered with the agent Git guard (`secretFiles`), whatever a
  module passes to `core.protectPaths`; engines already deny agents the file itself.
- The entire `runtimeDataPath/modules/` tree is registered as protected private data before
  either agent engine starts, including disabled/future modules and refreshed credential
  vaults. Module path registration updates (including clearing Git roots/keys) cannot remove
  this baseline. Ordinary file, search and shell tool access is refused even for owner-context
  managed agents; modules expose approved data through abilities or workspace exports instead.
  This is a tool guard, not isolation from arbitrary processes running under the same OS user.

### Coordinator notices

- With `coordinatorAgentId`, Densemble sends a fixed (non-LLM) text to that persona's owner
  private chat when a module goes `unavailable`/`failed` with a code different from the last
  one notified, and once when it is `ready` again. The ledger `notices.json` survives
  restarts, so a persisting failure is not re-sent.
- During `quietHours` a notice waits (`pending`) and goes once per module after the window,
  unless the reason is `urgent`. Re-evaluated every 60 s. No coordinator → no notices.
- A module's own notices: `CoreOffer.notifyOwner(text, dedupKey)` goes to the coordinator chat;
  `CoreOffer.notifyOwnerAs(agentId, text, dedupKey)` (spec 014) goes, with the same fixed text and
  outbox dedup, to the owner's private chat with `agentId` (a Copilot bot preferred). The host
  binds the caller: only an agent of `modules.<id>.agents`; false for any other agent, an agent
  with no owner private binding, before ready or while stopping, so a module falls back to
  `notifyOwner`. Quiet hours are the module's own concern, as for `notifyOwner`.

## Recording transcription

The `recordings` module (settings `modules.recordings.settings`, data
`runtimeDataPath/modules/recordings/`; owner docs
[`src/modules/recordings/README.md`](../src/modules/recordings/README.md)) owns one watched
folder; its file contract is shared with the owner's review tooling and does not change:

```text
<path>/review-log.tsv                                   read-only for Densemble
<path>/<recording>.<ext>                                root: filed when finished
<path>/YYYY/MM/DD/<name>.<ext>
<path>/YYYY/MM/DD/transcript_YYYY-MM-DD_<name, spaces as _>.txt
<path>/YYYY/MM/DD/<label>_transcript_….txt              written by review only
<path>/YYYY/MM/DD/transcript_….attempt-1.txt            written by review only
<path>/YYYY/MM/DD/.densemble-<uuid>.partial             Densemble temp only
```

- Media: m4a mp3 wav mp4 mkv mov flv webm ogg opus aac (case-insensitive); hidden,
  non-media files and other subfolders are ignored.
- A root file is filed when no process holds it open (`lsof`), it is unmodified
  for `quietMinutes` and ffprobe reads a positive duration; its day comes from an
  OBS name `YYYY-MM-DD HH-MM-SS.ext`, else the local mtime date. Filing is
  `link()` + `unlink()`: an existing target is a reported conflict, never
  overwritten; a same-inode root remnant of an interrupted move is removed; a
  symlinked or non-directory `YYYY/MM/DD` component is a `TARGET_UNSAFE` conflict.
  The folder is rescanned after every recording; an unreadable day folder is
  skipped (`RECORDINGS_FOLDER_UNREADABLE`), never fatal. FFmpeg/ffprobe read only
  local files (`-protocol_whitelist file`). The running tool's process group id
  is kept in `runtimeDataPath/modules/recordings/active-process.json`, so a restart after
  a crash ends an orphaned FFmpeg/whisper group before starting again.
- A recording is **done** when `<key>.txt`, `<label>_<key>.txt` or
  `<key>.attempt-N.txt` exists, even if the recording was deleted; a **retry** is
  pending when `review-log.tsv` has `retranscribe` for `<day>/<key>.txt` and no
  transcript exists — it runs with the `retry` settings: `retry.modelPath` (a
  stronger model), otherwise the first-pass model, VAD and flags.
  Two media files with the same key in one day: the oldest is transcribed, the
  others are reported as `SAME_KEY` conflicts.
- Densemble's only mutations: filing, creating a `<key>.txt` that did not exist
  (temp → `fsync` → exclusive `link()`), then writing `<key>.words.json` next to it
  (temp → `fsync` → `rename()`), and creating/removing its own
  `.densemble-*.partial`. Nothing is renamed, emptied or deleted otherwise.
- Recognition: whisper.cpp with Silero VAD, vocabulary prompt, language detected
  from speech, `-mc 0` (no carried text context) on the first pass, full JSON output
  (`-oj -ojf`) with DTW token times (`-nfa -dtw <preset from the model header>`). Token
  times are in VAD-processed time; they are mapped back with the "VAD segment N: start,
  end" lines whisper prints (segments joined with 0.1 s of overlap and 0.1 s of silence).
  Words are rebuilt from tokens. The post-filter works per whisper segment: tag-only
  segments dropped, runs of ≥ 3 identical segments or of ≥ 3 identical consecutive
  clauses — split at `, . ! ? …` — kept once.
- Transcript format (spec 006): `<key>.txt` has one line per phrase,
  `[HH:MM:SS] Label: text` (start time, floor to the second), or `[no speech detected]`.
  A phrase is a whisper segment split at speaker changes and at pauses (≥ 1.5 s after a
  sentence end, ≥ 3 s otherwise). `<key>.words.json` is
  `{ version: 1, speakers: string[], phrases: [{ start, end, speaker, text, words: [{ start, end, text }] }] }`
  in seconds of the original media, same text and labels.
- Speakers: sherpa-onnx (pyannote segmentation 3.0 + wespeaker ResNet34 embeddings,
  clustering threshold 0.7) in a child Node process on the decoded WAV, after recognition.
  Each word takes the speaker turn it overlaps most (else one within 1 s, else the previous
  word's); a 1–2 word run under 1 s inside a segment takes its neighbour's speaker. Labels:
  the cluster matching `speakers.ownerSamplePath` (cosine of CAM++ embeddings,
  `speakers.verificationModelPath`, ≥ `ownerThreshold`, default 0.5)
  → `speakers.ownerName` (default: top-level `ownerName`, else `Owner`); other clusters `Speaker N` by first appearance,
  from 2 when the owner matched, else from 1. Without models, with `speakers.enabled: false`
  or when separation fails every phrase is `Speaker`; a separation failure never fails the
  transcript (`RECORDING_SPEAKERS_UNAVAILABLE`). Doctor: `recordings-speakers`
  (`SPEAKERS_READY|MODEL_MISSING|RUNTIME_MISSING|DISABLED`).
- `provides` (`recordings/api.ts`): `transcribeMedia({ media, outputDirectory, key,
  durationSeconds, signal, onProgress?, onStart? })` → `{ transcript, words, speakers }` with
  the same pipeline (first-pass settings) writing `<key>.txt`/`<key>.words.json`, replacing
  earlier ones. It shares one lane with the folder worker (one transcription at a time) and
  the `SpeechGate`; errors carry `RECORDING_<reason>` codes.
- Digital silence: after decoding, FFmpeg `silencedetect`
  (`noise=<thresholdDb>dB:d=<minSeconds>`) runs over the WAV; spans
  `{ startSeconds, durationSeconds, toEnd? }` go to `status.json` (`current.silences`,
  `recent[].silences`), `recordings-status` and the ready notification
  ("no audio signal from 13:23 to the end (68 min)"), plus `RECORDING_SILENCE_FOUND`
  (`count`, `seconds`). A failed check never fails the transcription
  (`RECORDING_SILENCE_CHECK_FAILED`, no `silences` field). Recordings are
  processed one at a time, oldest first; a failure is remembered (path, size,
  mtime) until restart. Work files live under `runtimeDataPath/modules/recordings/work`
  and are removed on completion and at start.
- Voice first: one `SpeechGate` per service; a voice message stops (`SIGSTOP`)
  the recording's process group and continues it (`SIGCONT`) afterwards; paused
  time does not count toward the recording's timeout. `/stop` never reaches it.
- Status: `runtimeDataPath/modules/recordings/status.json` (0600, atomic) is read by
  `recordings-status [--json]` without the process lock (falling back to the spec 004
  `runtimeDataPath/recordings/status.json`, which the module renames into its data
  directory once at the first start); stale after 3 × poll
  interval → "service not running". macOS notifications "Transcription ready" /
  "Transcription failed" go once per outcome per file per run.
- Diagnostics (codes only): `RECORDINGS_STARTED|DISABLED|START_FAILED|PASS_FAILED|STATUS_FAILED|FOLDER_UNREADABLE`,
  `RECORDING_FILED|WAITING|CONFLICT|STARTED|PAUSED|RESUMED|DONE|FAILED|INTERRUPTED|NOTIFY_FAILED|ORPHAN_ENDED|SPEAKERS_UNAVAILABLE`,
  `RECORDING_MODEL_MISSING|ENGLISH_ONLY|UNSUPPORTED`; failure `reason` is one of
  `DECODE_FAILED ASR_FAILED TIMEOUT DISK_FULL TARGET_EXISTS MODEL_UNAVAILABLE OUTPUT_INVALID`.

## Reels

The `reels` module (spec 006; settings `modules.reels.settings`, `requires: ["recordings"]`,
data `runtimeDataPath/modules/reels/`; owner docs
[`src/modules/reels/README.md`](../src/modules/reels/README.md), agent reference
[`INSTRUCTIONS.md`](../src/modules/reels/INSTRUCTIONS.md)) is a toolbox with four abilities:
`reels_prepare { source, fresh? }`, `reels_transcript { video, from?, to? }` (read-only),
`reels_cut { video, reels: [{ start, end, title, subtitles?, showTitle? }] }` and
`reels_status { video? }` (read-only).

```text
<folder>/<video id>/video.json                { version: 1, id, title, durationSeconds, source, media, preparedAt, speakers }
<folder>/<video id>/source.<ext>              yt-dlp download (≤ maxHeight, H.264 preferred, merged to MP4); removed after each cut
<folder>/<video id>/transcript.txt            same format as recordings
<folder>/<video id>/transcript.words.json
<folder>/<video id>/cuts.md                   appended per cut request
<folder>/<video id>/reels/NN-<slug>.mp4       exclusive link(); numbering continues
runtimeDataPath/modules/reels/jobs.json       20 newest jobs; running at restart → REELS_INTERRUPTED
runtimeDataPath/modules/reels/work/           overlay PNGs, removed at start and after each job
```

- `folder` defaults to `<workspacePath>/raw/reels`, must be inside an owner workspace and
  disjoint from managed paths (`REELS_FOLDER_OUTSIDE_WORKSPACE`, `UNSAFE_PATH_OVERLAP`); it is
  created at start (`REELS_FOLDER_UNAVAILABLE`). Video ids: `yt-<11-char id>` for YouTube
  links (watch, youtu.be, shorts, live, embed), `file-<12 hex of sha256(relative path, size,
  mtime)>` for workspace files, which are read in place and checked unchanged before cutting
  (`REELS_SOURCE_CHANGED`).
- Hard limits in code: every ability refuses a non-owner (`REELS_OWNER_ONLY`) and a session
  workspace that does not contain the folder (`REELS_WORKSPACE_DENIED`); nothing is
  published; the only network access is yt-dlp; cutting only reads a workspace source and the
  transcript; existing reels are never replaced (`REELS_TARGET_EXISTS`). A YouTube download is
  removed after a successful cut (`REELS_SOURCE_REMOVE_FAILED` when that fails) and a later cut
  fetches it again first (`fetching` stage of the cut job; `REELS_SOURCE_MISSING` internally).
- Jobs run one at a time (FIFO): prepare = `fetching` (yt-dlp `--dump-single-json` first:
  live → `REELS_VIDEO_LIVE`, > `maxVideoMinutes` → `REELS_VIDEO_TOO_LONG`, then the download)
  → ffprobe → `transcribing` (`RecordingsApi.transcribeMedia`); cut = `cutting`. Progress,
  ETA and failures are in `reels_status` and the module's `/status` line; tool processes are
  registered with the `SpeechGate`. A finished prepare/cut wakes the agent in the requesting
  chat; each reel is sent there with `ctx.chat.sendFile`.
- Cut lists: 1–20 entries, each 5 s – 3 min, inside the video, non-overlapping, title 1–120
  characters without control characters; the whole list is rejected
  (`REELS_CUTS_REJECTED`, message `reel N: CODE; …`) before anything is cut. Boundaries snap
  onto whole words with a 0.15 s pad that never reaches a neighbouring word.
- Rendering: FFmpeg `-ss/-t` on the source, `scale … force_original_aspect_ratio=increase,
  crop=1080:1920`, 30 fps, overlay of one concat-demuxer PNG stream (title during the first
  3 s, subtitle cards of ≤ 2 lines within one phrase, current word in yellow) drawn with
  sharp; libx264 `-crf 21` with `-maxrate` so the file stays under 45 MB (≤ 8 Mbit/s), AAC
  128 kbit/s; temp file → exclusive `link()`. Render codes: `REELS_RENDER_FAILED`,
  `REELS_OVERLAY_FAILED`, `REELS_OUTPUT_INVALID`, `REELS_DISK_FULL`, `REELS_TIMEOUT`,
  `REELS_TOOLS_MISSING`, `REELS_TARGET_EXISTS`.
- Diagnostics: `REELS_VIDEO_PREPARED`, `REELS_PREPARE_FAILED` (`code`), `REELS_CUT_DONE`
  (`count`), `REELS_CUT_FAILED` (`code`), `REELS_JOBS_WRITE_FAILED`. Doctor: `reels-folder`,
  `reels-yt-dlp`.

## Video editor

The `video-editor` module (settings `modules.video-editor.settings`, `requires: ["recordings"]`, data
`runtimeDataPath/modules/video-editor/`; [`README.md`](../src/modules/video-editor/README.md), agent reference
[`INSTRUCTIONS.md`](../src/modules/video-editor/INSTRUCTIONS.md)) makes a rough cut inside a project of an editing program:
`video-editor_rough_cut`, `_pending` (read-only), `_decide`, `_drop`, `_restore`, `_status` (read-only).

- Transcription is `RecordingsApi.transcribeMedia`; pauses come from `findPauses` of the recordings API (FFmpeg
  `silencedetect`, −35 dB, 0.3 s). `pipeline/run.py` (Python ≥ 3.9, standard library) turns them into a cut list.
- All clips of the main track become one sound file, so times everywhere are seconds of the timeline before the cut.
- `connectors/contract.ts` is the seam to a program: `projects`, `open` (its clips), `write(project, ranges)`. `capcut` is the
  only one.
- CapCut: only the main track may be used. `densemble-original.json` (timeline before the cut; an earlier one is
  `densemble-original-<ms>.json`) and `densemble-written.json` (what was written last, to notice the owner's edits) are in the
  project folder; every write is temp file → rename; numbers are kept as CapCut wrote them.
- Diagnostics: `VIDEO_EDITOR_DONE`, `VIDEO_EDITOR_FAILED` (`code`), `VIDEO_EDITOR_JOBS_WRITE_FAILED`. Doctor:
  `video-editor-capcut`, `video-editor-pipeline`, `video-editor-python`.

Background jobs of `reels` and `video-editor` use one queue, `createJobQueue` of `core-api.ts`.

## Social

The `social` module (spec 010; settings `modules.social.settings`, `optionalRequires:
["analytics"]`, data `runtimeDataPath/modules/social/`, secrets `modules.social.*` in
`secrets.local.json`) schedules, previews and publishes posts to Telegram, Threads and LinkedIn
through one network-agnostic connector contract, with Cloudflare R2 for media fetched by link.
`provides` (`social/api.ts`): `check`, `preview`, `schedule`, `accounts`, `outcomes`. Secrets
are entered only with the owner-run CLI `npm run social-setup -- <command>`. Owner docs
[`src/modules/social/README.md`](../src/modules/social/README.md), agent reference
[`INSTRUCTIONS.md`](../src/modules/social/INSTRUCTIONS.md).

## Content

The `content` module (spec 012, 015; settings `modules.content.settings`, `optionalRequires:
["social"]`, data `runtimeDataPath/modules/content/`) is a board from ideas to scheduled posts,
in spaces, served on a local address (default `127.0.0.1:4710`) from a keyed link for the owner, or
for a team behind `web.publicUrl` with Google sign-in (`auth.mode: "google"`, secret
`modules.content.googleClientSecret`; people known by their Google email; server runbook
[`DEPLOY.md`](../src/modules/content/DEPLOY.md), Docker port override `docker/compose.content.yaml`), with a chat
with the space's agent in each post through module conversations. Posts for `social` accounts
are checked and scheduled through `social`'s API; without it they are published by hand. Data
lives in embedded Postgres (PGlite) or a Postgres server; daily backup restores with
`npm run content-restore -- <backup.json> <module data folder>`. Owner docs
[`src/modules/content/README.md`](../src/modules/content/README.md), agent reference
[`INSTRUCTIONS.md`](../src/modules/content/INSTRUCTIONS.md), board API
[`docs/http-api.md`](../src/modules/content/docs/http-api.md).

## Git sync

The `git-sync` module (spec 008; settings `modules["git-sync"].settings.workspaces.<workspaceId>`,
data `runtimeDataPath/modules/git-sync/`; owner docs
[`src/modules/git-sync/README.md`](../src/modules/git-sync/README.md), agent reference
[`INSTRUCTIONS.md`](../src/modules/git-sync/INSTRUCTIONS.md)) keeps a workspace and one branch of an
SSH repository in step, both ways.

- Settings per workspace: `repository` (SSH URL), `branch` (default `main`), `keyPath` (0600 regular
  file outside every workspace and managed path), `intervalMinutes` (1–1440, default 5), `holdBack`
  (≤ 50 globs). Module-level: `failureNoticeMinutes` (5–1440, default 30), `knownHostsPath` (default:
  built-in GitHub host keys, rechecked and rewritten before every cycle; an override must lie outside
  every workspace — else module `unavailable/GIT_SYNC_KNOWN_HOSTS_INSIDE_WORKSPACE` — and is
  registered as a secret file). A bad workspace entry fails only that workspace.
- Git runs as the system `git` (≥ 2.34; absolute path resolved at start, `/usr/bin` first, then
  `PATH`) with an isolated environment: no system/global config, no hooks, fsmonitor, credential
  helpers or agent-provided SSH options; the key only through `GIT_SSH_COMMAND` (absolute `ssh`) with
  `StrictHostKeyChecking=yes`; network calls name the configured URL. `.git/config` must hold only
  allowlisted keys (what `git clone` writes, plus `user.*`, `pull.rebase|ff`, `branch.*.rebase`,
  `extensions.objectformat`), else paused (`GIT_SYNC_REPOSITORY_CONFIG_UNSAFE`); this and `.git`
  being a real folder are rechecked before every stage, rebase and network step. Push is exactly
  `HEAD:refs/heads/<branch>`; any forcing, deleting or mirroring argument throws
  `GIT_SYNC_FORBIDDEN_ARGS` (never force, never rewrite). The stop signal ends network calls only;
  local Git work and its cleanup always complete (bounded by timeouts).
- Concurrency (`src/application/workspace-gate.ts`): a run holds its session workspace and linked
  workspaces shared from just before `open()` until `finishContext`; a sync holds one root exclusively,
  with writer preference. `CoreOffer.gate` exposes `exclusive`, `activeRuns`, `onRunEnded` (`EndedRun`:
  run, scope, agent, requester, proactive, roots, `startedAt` — when the run asked for its roots —
  and `endedAt`). Each workspace's first cycle queues its exclusive hold synchronously during module
  start, before any run can enter. The hold is never released while Densemble's own rebase is in
  progress or its hold-back stash is unpopped (failing that: `GIT_SYNC_REBASE_STUCK`, hold kept).
- Cycle: commit pending changes (one commit per finished run; concurrent runs share one; author
  `<agent> <<agentId>@agents.densemble.invalid>`, `Requested-by:`/`Densemble-Run:` trailers;
  secret-looking or `holdBack` files never staged; the staged blobs are scanned again right before
  the commit) → fetch → rewrite check → rebase → outgoing-blob scan (`GIT_SYNC_SECRET_IN_HISTORY`,
  paused, files named in the notice) → push. Secret scanning covers whole files, text and binary;
  files over 20 MB are held back. Triggers: start, interval, 10 s after the last run holding the
  root ends, `git-sync_resume`. Leftovers are settled at each cycle's start under the hold: a rebase
  is aborted only when it matches the marker (`onto`, `orig-head`) saved in `state.json` before
  Densemble started it; any other rebase or merge is never continued or aborted
  (`GIT_SYNC_REPOSITORY_STATE_UNEXPECTED`, paused); the hold-back stash is popped (a conflicting pop
  keeps it: `GIT_SYNC_STASH_CONFLICT`, retried every cycle). A stop keeps whatever the cycle already
  did (commits, copies, remote head); only its state reverts.
- Conflicts: the repository's side stays; the agent's version (index stage 3, so renames and
  file/folder swaps keep it too) becomes `<stem>.conflict-<agent>-<UTC stamp><ext>` beside the file
  and is pushed (a copy of a held-back file stays held, sticky, while it exists); a backup ref
  `refs/densemble/backup/*` marks the pre-rebase head. An untracked (ignored) local file an incoming
  file would replace is moved aside as a `densemble` copy first. `CoreOffer.wakeRunChat` asks the
  agent, in the chat of the run that made the change, to merge and delete the copy (only when that
  chat's current workspace is the root or links it, and only for roots the calling module registered
  through `protectPaths`). Paths in the note are quoted; names with control/bidi characters go to the
  owner instead. One pending wake per chat; an attempt counts only for a run of that chat started
  after the wake. Merged = the copy left `HEAD`. Refused wake, two attempts or 30 min → the copy
  stays and the owner gets one notice.
- Pause only for `GIT_SYNC_HISTORY_REWRITTEN` (resume with `git-sync_resume`: local work is replayed
  onto the new history), `GIT_SYNC_CONFIG_MISMATCH` and `GIT_SYNC_REPOSITORY_CONFIG_UNSAFE` (config +
  restart), `GIT_SYNC_REPOSITORY_STATE_UNEXPECTED` and `GIT_SYNC_SECRET_IN_HISTORY` (fixed by hand in
  the folder; rechecked every cycle). Agents keep working; commits stay local while paused.
- Files: `state.json` (per-workspace state, last success, pending runs, conflicts, held-back files,
  rebase marker; 0600, atomic), `notices.json` (ledger), `known_hosts`.
- Notices via `CoreOffer.notifyOwner` (coordinator chat; `canNotifyOwner` false → doctor
  `GIT_SYNC_NOTICES_UNAVAILABLE`): settings/key/folder/rewrite, stash conflict, secret in outgoing
  history, unexpected repository state at once (those and rewrite/mismatch urgent),
  network/auth/race/read-only after `failureNoticeMinutes` (`UNREACHABLE`, `TIMEOUT`, `PUSH_RACE` are
  one failure for `since` and the ledger), one recovery, unmerged copies and held-back files once each.
- Abilities (owner only): `git-sync_status { workspace? }` (read-only), `git-sync_resume { workspace }`.
  `/status` line per workspace; doctor `git-sync-git`, `git-sync-notices`, `git-sync-key:<id>`,
  `git-sync:<id>`, plus the warning `GIT_SYNC_TOOL_PATH_WRITABLE` (`git-sync-git-path`,
  `git-sync-ssh-path`) and `git-sync-known-hosts` when `knownHostsPath` lies in a workspace.

### Agent Git guard

`src/agents/git-guard.ts`, called beside the detached-process check in both engines' pre-tool hooks and
permission callbacks, for every user including the owner:

- Always `TOOL_GIT_DESTRUCTIVE_REJECTED`: force pushes (`-f`, `--force*`, `--mirror`, `--delete`, `-d`,
  `--prune`, `+`/`:` refspecs), history rewriting (`filter-branch`, `filter-repo`, `replace`,
  `reflog expire|delete`, `update-ref -d|--stdin`, `gc --prune`, `prune`), Git aliases and forcing
  push/mirror config (also via `-c` and `GIT_CONFIG_*`), direct writes to Git config files, destructive
  `gh` repository commands and `gh api` writes. Unparseable shell that mentions `git`/`gh` is refused.
- In a synced root (`CoreOffer.protectPaths`) `TOOL_GIT_SYNCED_WORKSPACE_REJECTED`: every Git command
  except read-only ones (`status`, `log`, `diff`, `show`, `blame`, `grep`, `ls-files`, `shortlog`,
  `rev-parse`, `describe`, `cat-file -p|-t|-s`), any path in `.git`, the repository keys and the module
  data folder.
- Lexical, not a sandbox: scripts the agent writes and runs are not inspected. The hard boundary is the
  repository's own branch protection (block force pushes and deletions), which the module README requires.

## Platforms

The supported platforms, the container and its guards are described in
[platforms](platforms.md); everything platform-specific lives in `src/platform/`
(a test enforces that no other file reads `process.platform`/`process.arch`).
Start codes: `PLATFORM_UNSUPPORTED` (anything but darwin-arm64 and glibc
linux-x64/arm64), `CONTAINER_ROOT_FORBIDDEN` (effective uid 0, on every platform),
`CONTAINER_STATE_NOT_MOUNTED` (with `DENSEMBLE_CONTAINER=1`, a data or engine home
on the container's own filesystem or a tmpfs). `doctor` adds a `platform` check
(`PLATFORM_NATIVE` / `PLATFORM_CONTAINER`, id in `details.platform`). A module may
declare `platforms: ("darwin" | "linux")[]`; recordings and reels declare `darwin`.
Process identity on Linux comes from `/proc` (`started` = boot id + start ticks,
`command` = `/proc/<pid>/exe`, or the emulated program under Rosetta/QEMU). `login copilot|claude` runs the pinned engine login
against the service home under the instance lock; `service-unit` (alias `launchd`)
prints a launchd plist on macOS or a systemd user unit on Linux.

## Remaining adapter responsibilities

`AgentRuntime` (`open`, `execute`, `setModel`, `models`, `disconnect`,
`deleteSession`, `shutdown`) uses `RuntimeCommand`/`RuntimeEvent`, never SDK types.
`Session.engine` (`copilot` | `claude-code` | `cursor`) is fixed at creation.
Migration 3 added the column (default `copilot` for rows that predate engines).
Migration 5 rebuilds `sessions` with foreign keys off — a parent table cannot be
dropped while they are enforced, and the pragma cannot change inside a transaction —
so the check can include `cursor`. The service composes an engine router that
dispatches every call by that engine. A missing runtime is
`CLAUDE_CODE_NOT_CONFIGURED`, `CURSOR_NOT_CONFIGURED` or `ENGINE_NOT_CONFIGURED`.
Each engine refuses foreign sessions with `SESSION_ENGINE_MISMATCH`.
`deleteSession(..., engine)` receives the engine from the deletion journal (legacy
entries are Copilot). A Cursor journal entry accepts only a local agent id
(`agent-…`) or null; anything else, including `densemble-…` and `bc-…`, is
`DELETION_JOURNAL_INVALID`. Deletion resolves the cwd from the JSONL agent store
for that id and does not guess the workspace the caller still has. Optional
`supportsSteering(session) === false` (Claude Code) makes the application leave
new input queued for the next turn instead of steering. Cursor and Copilot report
steering support. A Cursor steer that does not return `complete_delivered` is
`STEERING_UNSUPPORTED`. Claude Code provider session IDs are the Densemble session
UUID; Copilot's remain `densemble-<uuid>`; Cursor's are the local agent id.
`login cursor` runs `Cursor.auth.login` into `cursor.homePath` under the instance
lock. `doctor` adds `cursor-authentication` and, when that is ready,
`cursor-models` (`ENGINE_CURSOR` on `bot-engine:<id>`), and only when a bot's
engine is `cursor`.
`MediaPreparation` (`prepare`, `transcribe`, `exportFile`, `cleanup`) handles IO,
format/resource validation, subprocess cancellation and filesystem confinement.
Its production `releaseRun`/`removeArtifacts` hooks release pins only after
confirmed termination and remove only session-deletion artifacts.
`DeliveryTransport` (`deliver`, `preview`, `acknowledgeCallback`) and
`IngressHandler.handle` join Telegram to the application without Telegram types.
Telegram owns the only durable outbox consumer and maps prompts to the final
keyboard-bearing chunk. Application only enqueues; terminal transitions call
`invalidatePreview` to clear cached and remote interim content.
Engines emit `activity` runtime events (`call`, `tool`, `phase: start|end`, raw `input`, `ok`) for
the main agent's tool calls (Claude Code `tool_use`/`tool_result`, Copilot
`tool.execution_start/complete`, Cursor `tool-call-started/completed`). `application/activity.ts`
labels them in Ukrainian («Шукаю в інтернеті: …», «Читаю файл x.md», «Виконую команду: ffmpeg»):
only file names, hosts and program names, never paths or command arguments; module abilities by
their `AbilitySpec.activity` (`ModuleHost.activityLabel`, «Модуль <id>: <verb>» without one). The
run's `⏳` preview is the progress text (`renderActivity`: total time, the newest eight steps with
times, the running one marked, then the answer so far), refreshed every
`progressIntervalMs` (5 s) so its times move, and deleted when the answer arrives.
`DiagnosticSink.record` accepts fixed codes and non-object metadata, not prompts.

Bootstrap/process locking, runtime ownership and permission callbacks, ordered
polling/controls, actual bounded stop, model availability, parsing/ASR and safe
file delivery remain application/adapter work; this state layer does not fake
any of those guarantees.
