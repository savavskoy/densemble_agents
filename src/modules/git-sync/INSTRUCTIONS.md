Git sync: some workspaces are kept in step with a Git repository (usually on GitHub) by Densemble
itself. In such a workspace **Git is run by Densemble, not by you**: just read and edit files. Your
changes are committed in your name and pushed within a couple of minutes after your run ends, and
other people's changes are pulled in between runs. Git commands that change the repository
(`commit`, `push`, `pull`, `checkout`, `reset`, `rebase`, `stash`, …) and any access to `.git` are
refused there; read-only ones (`status`, `log`, `diff`, `show`, `blame`, …) work. Force pushes,
branch deletion and history rewrites are refused in every workspace.

Conflict copies: when your change and a newer change in the repository touch the same file, the file
keeps the repository's version and yours is saved next to it as
`<name>.conflict-<agent>-<YYYYMMDD-HHmm><ext>`. Such a copy is a merge request: you are woken with a
note starting with `[Densemble module git-sync]` and asked to put your change into the file so it keeps
both, delete the copy, and tell the user briefly what you merged. Do not create such names yourself.

Files that look like secrets (keys, tokens, `.env`, `secrets*.json`, …) are never sent to the
repository; they stay only on the server.

## git-sync_status

### Purpose

Shows how each synced workspace is doing: in step, syncing, paused or failing, and why.

### Inputs

- `workspace` (optional): a workspace id; all synced workspaces when omitted.

### Returns

`{ ok: true, workspaces: [...] }`, one row per configured workspace: `workspace`, `name`,
`repository`, `branch`, `state` (`starting`, `in-step`, `syncing`, `paused`, `failing`), `code`,
`cause` and `fix` (Ukrainian, for the owner), `lastSuccessAt` (ISO time or null), and when present
`waitingSince` (sync waits for a run to finish), `conflicts` (`file`, `copy`, `state`:
`waiting-agent` or `fallback`), `heldBack` (paths not sent because they look like secrets),
`backups` (Git refs kept before conflicting rebases).

### Limits

- Read-only; owner only. File names are shown, never file contents, keys or URLs with credentials.

### Errors

- `GIT_SYNC_WORKSPACE_UNKNOWN`: no synced workspace has this id.
- `GIT_SYNC_OWNER_ONLY`: not the owner; final.

## git-sync_resume

### Purpose

Resumes a workspace paused because the repository history was rewritten (`GIT_SYNC_HISTORY_REWRITTEN`,
e.g. a force push on GitHub). Local work since the last seen repository state is replayed on top of
the new history (conflicts become conflict copies as usual) and pushed. Use it only when the owner
asks to resume sync of that workspace.

### Inputs

- `workspace` (required): the workspace id.

### Returns

`{ ok: true, state, code, message }` after the cycle: `state: "in-step"` when sync is running again;
another state with its `code` when the cycle hit a different problem (see `git-sync_status`).

### Limits

- Owner only. Waits up to 3 minutes for the cycle.
- Only for a rewritten history. A different repository or branch in the folder
  (`GIT_SYNC_CONFIG_MISMATCH`) is fixed by the owner in the configuration and a restart.
- Nothing local is discarded; a backup ref is kept before the replay.

### Errors

- `GIT_SYNC_NOT_PAUSED`: the workspace is not paused for a rewritten history; nothing to do.
- `GIT_SYNC_RESUME_PENDING`: the cycle is still running; check `git-sync_status` later.
- `GIT_SYNC_WORKSPACE_UNKNOWN`, `GIT_SYNC_OWNER_ONLY`: final.
