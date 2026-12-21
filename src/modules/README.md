# Modules

Optional features that plug into the core without core edits. A module is found by its id:
`modules.<id>` in `config.local.json` makes the host import `src/modules/<id>/index.js`, or, for
an external module, the built entry in `modules.<id>.path` (see below).

## Folder layout

```text
src/modules/
├── contract.ts       ModuleDefinition, ModuleContext, abilities, health and report types
├── core-api.ts       the only core surface a module may import
├── loader.ts         (id, path?) → dynamic import of ./<id>/index.js or <path>/dist/index.js (injectable in tests)
├── host.ts           resolve → start in dependency order → health → reverse bounded stop
├── INSTRUCTIONS.md   core instructions for every agent (English)
└── <id>/
    ├── index.ts         export const module: ModuleDefinition<Settings, Api>
    ├── api.ts           optional: public API for core and for modules that require this one
    ├── README.md        owner docs: settings, prerequisites, what it gives agents
    └── INSTRUCTIONS.md  English ability reference; required when the module has abilities
```

## Contract

See `contract.ts`. In short, a definition has `id` (equals the folder), `version`, optional
`requires` (hard dependency ids), optional `optionalRequires`, a zod `settings` schema, optional static `abilities`
(names `<id>_<verb>`, never `densemble_*`), `reasons` (Ukrainian cause and fix per module code),
optional `prepare(settings, core)` for path checks, optional `doctor(settings, core)`, and
`start(ctx)` returning an instance with `stop()` and optional `provides`, `invoke`, `status`.

`ctx` gives the validated `settings`, a private `dataPath` (`runtimeDataPath/modules/<id>/`),
`diagnostics` (module id added), `core`, `require<T>(id)`, `optional<T>(id)`, `run(task)`,
`fail(code)`, `recovered()`, `signal` (aborted on stop), `chat` and `schedule`.

- **Optional dependencies.** List ids in `optionalRequires`. They start first when enabled and
  resolved; `ctx.optional<T>(id)` returns their `provides` while they are `ready`, else
  `undefined`. A missing, disabled or failed optional module never changes your health, so
  always handle `undefined`. Optional edges never create `MODULE_DEPENDENCY_CYCLE`.
- **Scheduler.** `ctx.schedule.at(key, dueAt, payload)` stores a durable one-shot job (same key
  replaces it), `cancel(key)`, `list()`; register `onDue(job)` and `onMissed(job)` in `start`.
  Each job fires at most once (it is removed before the handler runs; a crash never repeats it).
  Polling is about every 15 s; quiet hours do not apply. Jobs overdue by more than 120 s when
  the service starts go to `onMissed` instead of `onDue`; register both handlers during `start()`,
  and note that `at()` called during `start()` with a time more than that window in the past
  goes to `onMissed`. A job without an `onMissed` handler is dropped when missed. A handler
  that takes over 60 s is abandoned (`MODULE_JOB_TIMEOUT`). Jobs not yet run when the module
  stops are kept for the next start. Persist anything you need to retry
  yourself. Other modules' jobs are invisible to you.
- **Conversations outside Telegram.** `ctx.agents.converse({ agentId, conversation, text, speaker, place })`
  runs one turn of an agent from `modules.<id>.agents` in the module's own conversation (spec 005
  FR-027–FR-031) and resolves with `{ ok: true, text }` or `{ ok: false, code }`; it never throws.
  Each `conversation` key (`[a-z0-9][a-z0-9:._-]{0,119}`, e.g. `post:<id>`) keeps its own history
  and never touches a Telegram chat; turns of one key run in order, at most two at once overall,
  15 minutes each, and stop with the module. The agent has its persona, the owner's workspace and
  its allowed abilities; permission requests are refused. Abilities of this module called from
  the turn get `call.conversation` set to the key, so the module can apply its rules to `speaker`.
  `ctx.agents.models(agentId, conversation)` gives the model of the next turn and the models the
  agent's engine offers; `ctx.agents.setModel(agentId, conversation, model)` switches it from the
  next turn, history kept (spec 005 FR-032–FR-033).
- **Owner notices.** `ctx.core.notifyOwner(text, dedupKey)` sends fixed text to the coordinator
  chat; `ctx.core.notifyOwnerAs(agentId, text, dedupKey)` to the owner's private chat with one of
  this module's own agents (false otherwise: fall back to `notifyOwner`). A repeated `dedupKey` is
  a no-op; a `false` means not sent, so keep the notice and retry.
- **Secrets.** `ctx.core.secrets.get(name)` reads `modules.<id>.<name>` of the root
  `secrets.local.json` (this module's keys only, read-only, `undefined` when absent). Never put
  a value in diagnostics, status lines, ability results or files.
- **Owner-local MCP.** The running service publishes ready abilities on a private local socket.
  `node dist/main.js mcp --config /absolute/config.local.json` exposes them to the owner's local Claude session over MCP stdio as
  `agentId: "owner-local"`; the service must already be running. This is separate from the
  Telegram agent guard: agent allowlists do not apply, but each module still applies its own
  owner permissions and hard limits. Honor `call.signal` for cancellation, and never return
  credentials or exception text. The local OS account is the trust boundary; see the
  [owner-local contract](../../docs/contracts.md#owner-local-mcp) and
  [client setup](../../docs/native-setup.md#owner-local-module-mcp).

### External modules

A module can live outside this repository (for example a private repo): set
`"modules": { "<id>": { "path": "/abs/or/relative/to/config", ... } }`. The host imports
`<path>/dist/index.js` (else `<path>/index.js`), reads `<path>/INSTRUCTIONS.md`, and applies the
same checks as for a built-in module. It may import only what a built-in one may (the `core-api`
surface, npm packages); its folder must not overlap a service-owned root (code, config, data,
homes, secrets file) or any workspace. A bad path or a folder without a valid module is `MODULE_PATH_INVALID`.

Health: `disabled` (never loaded), `unavailable` (unknown id, invalid settings, missing
instructions, bad ability names, dependency problems, `ModuleError(code, { unavailable: true })`
from `start`), `starting`, `ready`, `failed` (`start` threw, `ctx.fail`, a `ctx.run` rejection;
`ctx.recovered()` returns to `ready`). A module whose dependency leaves `ready` becomes
`unavailable` and stays so until the next restart. Codes are fixed strings; diagnostics never
carry paths, content or secrets.

## Rules

- Imports: node built-ins, npm dependencies, the module's own folder, `../core-api.js`, and
  `../<id>/api.js` of a module listed in `requires` or `optionalRequires` (for an optional one, types
  only: read its API through `ctx.optional`). Nothing else.
- Core code outside `src/modules/` may import a module only through its `src/modules/<id>/api.ts`
  (e.g. `recordings-status` reads `recordings/api.ts`), never its internals.
- Background work goes through `ctx.run(task)` so a failure marks only this module `failed`.
  An unhandled rejection outside `ctx.run` is a module bug.
- Stop promptly: `stop()` is bounded (10 s) and `ctx.signal` is aborted first.
- `INSTRUCTIONS.md` describes abilities (Purpose, Inputs, Returns, Limits, Errors), never
  workflows; hard limits live in code.

## Adding a module

1. Create `src/modules/<id>/` with `index.ts`, `README.md` and, if it has abilities,
   `INSTRUCTIONS.md`.
2. Add `"modules": { "<id>": { "agents": [...], "settings": {...} } }` to `config.local.json`
   and run `make restart`. No core file changes.
