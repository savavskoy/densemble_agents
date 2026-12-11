# Git sync module

Keeps a workspace folder in step with a Git repository (usually on GitHub), so people edit the
same knowledge base on GitHub while agents edit it through Telegram. Densemble commits every
finished agent run in the agent's name (the requester in the message), pulls people's changes
between runs and pushes without ever forcing. Spec:
`specs/008-workspace-git-sync` in the knowledge base. Step-by-step setup for users:
[user guide](../../../docs/user-guide/git-sync.md).

- Id: `git-sync`, version `1.0.0`; `requires`: none; works on macOS, Linux and in the container.
- Optional: absent from `config.local.json`, or a workspace not listed in its settings → no sync,
  today's behaviour. Only the agent Git guard's "always refused" list (force push, branch deletion,
  history rewrite) applies everywhere.

## What it does

One sync cycle per workspace at a time — at start, every `intervalMinutes`, 10 s after the last
run working in the workspace ends, and on `git-sync_resume`:

1. waits until no agent run holds the workspace (runs that start meanwhile wait the few seconds a
   cycle takes);
2. checks the key file and that the folder is still a clone of the configured repository and branch;
3. commits local changes — one commit per finished run (author: the agent; `Requested-by:` the
   person; concurrent runs in one workspace become one commit with `Co-authored-by:`), changes
   made outside a run as `Densemble`; files that look like secrets are held back;
4. fetches, refuses a rewritten history (pause), rebases local commits onto the repository and
   pushes (`git push <url> HEAD:refs/heads/<branch>`, never `--force`).

Git runs isolated: the key is only passed to `ssh -i`; user/system Git config, hooks and
repository-config programs are ignored; host keys are pinned (GitHub's published keys). `git` and
`ssh` are resolved once at start to absolute paths (`/usr/bin` first, then `PATH`; a too-old
`/usr/bin/git` falls back to the next one). Before every step that stages, rebases or talks to the
network, the cycle rechecks that `.git` is still a real folder and its config still passes the
allowlist; what is actually staged is scanned for secrets right before each commit, and every blob
a push would send is scanned right before the push.

A stop (service shutdown) only ends network calls. Local Git work — a rebase, its cleanup, the
hold-back stash — is finished or cleanly aborted first, and the workspace is never handed back to
agents mid-rebase. A rebase is recorded in `state.json` before it starts, so after a crash the next
start aborts **its own** rebase and redoes the cycle; a rebase or merge Densemble did not record is
never continued or aborted (`GIT_SYNC_REPOSITORY_STATE_UNEXPECTED`).

## Prerequisites

- `git` ≥ 2.34 and an OpenSSH client (`ssh`) in `/usr/bin` or `PATH`. macOS: Xcode command line tools or
  `brew install git`; the container image ships both. Missing or too old → module `unavailable`
  (`GIT_SYNC_GIT_MISSING` / `GIT_SYNC_GIT_TOO_OLD`).
- The workspace folder is either **empty** (Densemble clones into it) or already a clone of the
  configured repository on the configured branch. Anything else is left untouched and reported.
  A workspace with `"agentSource": true` must be cloned before start (agents are read from it
  while the configuration loads, before modules run): `git clone` it once with the deploy key.
- In the container the workspace mount must be writable (`:rw`) and the key mounted read-only
  next to the state, e.g. `/state/keys/` (compose lines: `docs/platforms.md`).
- A coordinator (`coordinatorAgentId`) to receive notices.

## Deploy key (GitHub)

A deploy key gives access to exactly one repository. One key per repository.

1. On the server (or the Mac running Densemble), outside every workspace and outside Densemble's
   code and runtime data:

   ```bash
   mkdir -p ~/densemble-keys && chmod 700 ~/densemble-keys
   ssh-keygen -t ed25519 -N "" -C "densemble kb-tech" -f ~/densemble-keys/kb-tech
   chmod 600 ~/densemble-keys/kb-tech
   ```

   Container: put it under the state folder, e.g. `/state/keys/kb-tech` (host path mounted
   read-only).
2. GitHub → the repository → **Settings → Deploy keys → Add deploy key**: title `Densemble`,
   paste the contents of `kb-tech.pub`, tick **Allow write access**, **Add key**.
3. Set `keyPath` to the private key file (not `.pub`). The module only `stat`s the file (exists,
   regular file, not a symlink, mode without group/other bits) and passes its path to `ssh`; it
   never reads, copies or logs it. Agents cannot read it (Git guard).

Without write access pulls work and pushes fail with `GIT_SYNC_KEY_READ_ONLY`.

## GitHub branch protection

Required before enabling sync. It is the only hard boundary that also stops a leaked key or an
indirect trick from rewriting history:

- GitHub → repository → **Settings → Rules → Rulesets → New branch ruleset** (or **Branches → Add
  branch protection rule**), target `main` (your `branch`):
  - **Block force pushes**;
  - **Restrict deletions**;
  - no bypass list entry for deploy keys.

Note: for **private** repositories GitHub offers rulesets and branch protection only on paid
plans (Pro, Team, Enterprise). On the Free plan this layer is unavailable; the owner then relies
on Densemble never forcing (enforced in code and tested) and the agent Git guard, plus GitHub
keeping a force push visible and recoverable for a while.

## Settings

In `config.local.json`, then `make restart`:

```json
"coordinatorAgentId": "barry",
"workspaces": [
  { "id": "tech", "name": "Technical base", "access": "shared", "ownerUserId": 111,
    "path": "/workspaces/tech", "agentIds": ["barry"] }
],
"modules": {
  "git-sync": {
    "agents": ["barry"],
    "settings": {
      "failureNoticeMinutes": 30,
      "workspaces": {
        "tech": {
          "repository": "git@github.com:MaxiTalk-School/kb-tech.git",
          "branch": "main",
          "keyPath": "/state/keys/kb-tech",
          "intervalMinutes": 5,
          "holdBack": ["private/**"]
        }
      }
    }
  }
}
```

| Setting | Default | Meaning |
|---|---|---|
| `workspaces.<id>` | — | key: an id from `workspaces[]` (`GIT_SYNC_WORKSPACE_UNKNOWN` otherwise) |
| `repository` | — | SSH URL `git@host:owner/repo(.git)` or `ssh://git@host[:port]/owner/repo(.git)` |
| `branch` | `main` | branch to sync |
| `keyPath` | — | private deploy key; relative paths resolve from the config file's directory; must lie outside every workspace, the code and runtime data |
| `intervalMinutes` | `5` | 1–1440 |
| `holdBack` | `[]` | up to 50 extra globs (`*`, `**`, `?`) never sent |
| `failureNoticeMinutes` | `30` | 5–1440; how long a network/key-access failure must last before a notice |
| `knownHostsPath` | GitHub keys | a `known_hosts` file for non-GitHub hosts; must lie outside every workspace (module `unavailable/GIT_SYNC_KNOWN_HOSTS_INSIDE_WORKSPACE` otherwise); agents cannot read or write it. The built-in file is checked before every cycle and rewritten when changed |

`agents` lists personas that get `git-sync_status` and `git-sync_resume` (owner chats only). Sync
itself runs for every agent writing to a synced workspace.

Malformed settings (unknown keys, wrong types) → module `unavailable/MODULE_SETTINGS_INVALID`;
the service starts. A problem with one workspace entry (unknown id, bad URL, key path) fails only
that workspace; the others sync.

## Conflicts: the first change wins, the agent merges

People's edits reach GitHub first, so when an agent's change and a newer repository change touch
the same file:

1. the file keeps the **repository's version**; the agent's whole version is written next to it
   as `decisions.conflict-barry-20261110-1405.md` (UTC time; `densemble` for changes made outside a
   run); both are pushed. Nothing is lost; sync does not stop. A backup ref
   `refs/densemble/backup/<time>` marks the pre-rebase local state.
2. Densemble wakes the agent **in the chat where the edit was requested** with a fixed note asking
   it to merge its change into the file, delete the copy and tell the user what it merged. Its
   result is an ordinary commit. "Done" is read from Git (the copy is gone), not from the reply.
3. Fallback — one Telegram notice to the owner naming the workspace, file and copy — when that chat
   can't be woken (moved to another workspace, change made outside a run), when the merge run ends
   with the copy still there twice, or after 30 minutes without a merge. The copy stays; ask any
   agent to merge it later, or do it on GitHub. Once the copy is deleted the record closes silently.

Renames and file/folder swaps are covered too: if people renamed a file the agent edited, the
copy sits next to the new name; if people put a folder where the agent changed a file, the copy is
named after that file. If the agent deleted a file people changed, the people's file stays and no
copy is made (there is nothing of the agent's to keep).

An untracked local file (usually one ignored by `.gitignore`) where an incoming change brings a
file is never overwritten: it is moved aside as `<name>.conflict-densemble-<time><ext>` first and
reported like an unmerged copy; it is pushed unless it looks secret, matches `holdBack` or is still
ignored (then it stays local).

The agent's wake note quotes every path; a file name with control or direction-changing characters
gets the owner notice instead of a wake. Only one wake per chat is pending at a time.

Nobody runs Git commands for this.

## History rewrite: pause and resume

If the repository history was rewritten (force push, branch deleted and recreated), the workspace
pauses (`GIT_SYNC_HISTORY_REWRITTEN`, urgent notice). While paused, agents' changes are still
committed locally; nothing is fetched or pushed. To resume, tell an agent listed in
`modules.git-sync.agents` «віднови синхронізацію tech» (resume sync of `tech`): it calls
`git-sync_resume`, which keeps a backup ref, replays local work since the last seen repository
state on top of the new history (conflicts become copies as above) and pushes.

A folder that is a clone of another repository or branch (`GIT_SYNC_CONFIG_MISMATCH`) or whose
`.git/config` could run programs (`GIT_SYNC_REPOSITORY_CONFIG_UNSAFE`) also pauses; fix the
configuration or the folder, then `make restart`.

## What agents can and cannot do with Git

- In a synced workspace agents just edit files. Only read-only Git works (`status`, `log`, `diff`,
  `show`, `blame`, `grep`, `ls-files`, …); every other Git command, any access to `.git`, the key
  file and this module's data is refused (`TOOL_GIT_SYNCED_WORKSPACE_REJECTED`).
- Everywhere, for every user: force pushes, branch/repository deletion and history rewrites are
  refused (`TOOL_GIT_DESTRUCTIVE_REJECTED`).
- The guard is lexical: it stops ordinary and mistaken commands, not a determined escape (a script
  the agent writes and runs). Branch protection on GitHub is the hard boundary.

## Which workspaces not to sync

Everything in the folder except held-back files goes to the repository and to everyone with
access to it. Do not sync personal workspaces (health, finance, private notes), folders holding
credentials, or anything the repository's readers must not see. Secret-looking files (`.env`,
`*.pem`, `*.key`, `id_ed25519*`, `secrets*.json`, `credentials*.json`, `token*.json`, files with
private keys or GitHub/AWS/Slack/Telegram/OpenAI/Anthropic/Google tokens anywhere in the file, text
or binary) are held back automatically and reported once per version — but this is a safety net,
not a filter to rely on; add `holdBack` globs for anything else private. Files larger than 20 MB
cannot be scanned in reasonable time and are held back too (move them out of the workspace; GitHub
rejects files over 100 MB anyway). A conflict copy of a held-back file is itself held back for as
long as it exists, whatever its name.

## Status and doctor

- `/status` «Модулі»: `git-sync: tech: синхронізовано 12:05, 1 копія конфлікту · ops: пауза (переписана історія)`.
- `git-sync_status` (ability): full rows per workspace (state, code, cause, fix, last success,
  conflict copies, held-back files, backup refs).
- `make doctor` (service stopped): `git-sync-git` (version), `git-sync-git-path`/`git-sync-ssh-path`
  (warning `GIT_SYNC_TOOL_PATH_WRITABLE` only), `git-sync-known-hosts` (only when misplaced), `git-sync-notices` (notices go to the
  coordinator chat — see the core `coordinator` line), per workspace `git-sync-key:<id>` and
  `git-sync:<id>` (from `state.json`: ready only when in step and recently updated; otherwise
  `GIT_SYNC_SERVICE_NOT_RUNNING`; detail: repository, branch, last success).
- Notices to the coordinator chat: settings/key/folder problems, pauses, a stuck hold-back stash
  and secrets in outgoing commits at once (rewrite, mismatch and those even during quiet hours);
  network, access and timeout failures only after they last `failureNoticeMinutes` (alternating
  `UNREACHABLE`/`TIMEOUT`/`PUSH_RACE` count as one failure), then one recovery notice; an unmerged copy once; a held-back file once per
  version. Ledger: `runtimeDataPath/modules/git-sync/notices.json`.

## Troubleshooting

| Codes | What to do |
|---|---|
| `GIT_SYNC_WORKSPACE_UNKNOWN`, `GIT_SYNC_REPOSITORY_INVALID`, `GIT_SYNC_BRANCH_INVALID` | fix the settings, `make restart` |
| `GIT_SYNC_KEY_MISSING`, `…_UNREADABLE`, `…_PERMISSIONS` | fix the key file (`chmod 600`, no symlink); rechecked every interval |
| `GIT_SYNC_KEY_INSIDE_WORKSPACE` | move the key outside workspaces and Densemble's folders, update `keyPath`, restart |
| `GIT_SYNC_AUTH_FAILED` | add the deploy key to the repository; check the URL |
| `GIT_SYNC_KEY_READ_ONLY` | enable "Allow write access" on the deploy key |
| `GIT_SYNC_UNREACHABLE`, `GIT_SYNC_TIMEOUT`, `GIT_SYNC_PUSH_RACE`, `GIT_SYNC_CLONE_FAILED` | usually transient; retried every interval |
| `GIT_SYNC_HOST_KEY_MISMATCH` | never bypass; for non-GitHub hosts set `knownHostsPath` |
| `GIT_SYNC_FOLDER_MISSING`, `GIT_SYNC_FOLDER_NOT_REPOSITORY` | create an empty folder or move its contents away, restart |
| `GIT_SYNC_CONFIG_MISMATCH` | fix settings or the folder, restart |
| `GIT_SYNC_REPOSITORY_CONFIG_UNSAFE` | `.git/config` holds something outside the allowlist (what `git clone` writes — `core.repositoryformatversion`, `filemode`, `bare=false`, `logallrefupdates`, `ignorecase`, `precomposeunicode`, `symlinks`; `remote.origin.url`/`fetch`/`tagopt`; `branch.<b>.remote`/`merge`/`rebase` — plus `user.name`/`email`, `pull.rebase`/`ff`, `extensions.objectformat`); remove the rest (e.g. `pushurl`, `insteadOf`, `include`, filters, hooks), restart |
| `GIT_SYNC_REPOSITORY_STATE_UNEXPECTED` | a rebase or merge Densemble did not start is in progress: check `git status` in the folder, finish or abort it by hand; sync resumes by itself |
| `GIT_SYNC_REBASE_STUCK` | Densemble could not finish or abort its own rebase and keeps the workspace closed to agents: `make restart`; if it repeats, inspect `git status` |
| `GIT_SYNC_STASH_CONFLICT` | held-back files could not be put back after a rebase; they are safe in `git stash list` (`densemble-holdback`). Sync stays stopped (retried every interval) until an administrator pops it by hand and resolves the conflict |
| `GIT_SYNC_SECRET_IN_HISTORY` | a local commit that would be pushed contains a secret-looking file (named in the notice); nothing was pushed. Remove it from the unpushed commits by hand (e.g. `git reset --soft origin/<branch>`, drop the file, commit); sync resumes by itself |
| `GIT_SYNC_PATH_OUTSIDE_WORKSPACE` | a folder in the workspace is a symlink pointing outside it; remove the link |
| `GIT_SYNC_KNOWN_HOSTS_INVALID`, `GIT_SYNC_KNOWN_HOSTS_INSIDE_WORKSPACE` | point `knownHostsPath` at a readable regular file outside every workspace, restart |
| `GIT_SYNC_TOOL_PATH_WRITABLE` (doctor warning) | the folder holding the resolved `git`/`ssh` is writable by the service user (normal for Homebrew); make sure agents cannot write there |
| `GIT_SYNC_HISTORY_REWRITTEN` | ask an agent to resume sync of the workspace |
| `GIT_SYNC_WAITING_FOR_RUN` | an agent run holds the workspace too long; stop it (`/stop`) |
| `GIT_SYNC_GIT_MISSING`, `GIT_SYNC_GIT_TOO_OLD` | install/upgrade git, restart |

## Manual recovery (administrator only)

Densemble never resets or discards local work. Before every rebase with local commits and before a
resume it keeps the local state in `refs/densemble/backup/<YYYYMMDDTHHMMSSZ>`. With the service
stopped, an administrator can inspect it in the workspace folder:

```bash
git for-each-ref refs/densemble/backup/
git log --stat refs/densemble/backup/20261110T140501Z
git show refs/densemble/backup/20261110T140501Z:decisions.md
```

Restore content by copying files from a backup ref into the working tree and letting the next cycle
commit them — do not `reset`, force-push or delete branches. A held-back stash left after a failed
restore (`GIT_SYNC_STASH_CONFLICT`) is listed by `git stash list` as `densemble-holdback`; pop it
(`git stash pop`) and resolve any conflict by hand, then the next cycle continues.

## Files

- Data: `runtimeDataPath/modules/git-sync/` — `state.json` (per-workspace state, 0600),
  `notices.json` (notice ledger), `known_hosts` (pinned host keys). Git data stays in each
  workspace's `.git`.
- Code: `index.ts` (definition, reasons, abilities, status, doctor), `settings.ts`, `git.ts`
  (isolated runner, closed operation set), `folder.ts` (clone/adopt, crash recovery), `cycle.ts`,
  `merge.ts` (merge requests, fallback), `worker.ts` (per-workspace queue), `notices.ts`,
  `secrets.ts`, `state.ts`.
