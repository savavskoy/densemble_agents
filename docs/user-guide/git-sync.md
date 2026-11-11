# Workspace sync with GitHub

Densemble can keep a workspace folder in step with a GitHub repository. People keep
editing the repository as usual (on GitHub or in their own clone), agents edit the same
files through Telegram, and both sides see each other's changes within minutes. Nobody
copies files or runs Git commands by hand.

- [What it does](#what-it-does)
- [Before you start](#before-you-start)
- [Set up (once)](#set-up-once)
- [Check that it works](#check-that-it-works)
- [Everyday use](#everyday-use)
- [When two people change the same thing](#when-two-people-change-the-same-thing)
- [What agents can and cannot do](#what-agents-can-and-cannot-do)
- [Checking status](#checking-status)
- [When something goes wrong](#when-something-goes-wrong)
- [Turning it off](#turning-it-off)

Administrator details (all settings, every error code, manual recovery):
[module README](../../src/modules/git-sync/README.md).

## What it does

- **From people to agents:** every few minutes Densemble pulls new commits from GitHub,
  but never while an agent is working in that workspace.
- **From agents to people:** when an agent finishes a task that changed files, Densemble
  commits the changes in the agent's name (the commit names who asked) and pushes them.
- **Never forces:** Densemble never rewrites history on GitHub. Agents cannot either.
- **Secrets stay home:** files that look like passwords or keys (`.env`, `*.key`,
  `secrets*.json`, files containing tokens) are never sent; you get one message about each.

## Before you start

- Densemble already running (see [native setup](../native-setup.md) or the container
  guide in [platforms](../platforms.md)).
- `git` 2.34 or newer and `ssh`. On a Mac they come with the Xcode command line tools
  (`xcode-select --install`); the container image has both.
- A **coordinator** agent (`coordinatorAgentId` in `config.local.json`): problems are reported
  in its chat.
- **Admin rights on the GitHub repository**, to add a key and protect the branch.
- For a **private** repository, a paid GitHub plan (Pro for a personal account, Team for an
  organization): only paid plans can protect a branch from force pushes. See step 3.

Think about what goes into the repository: everything in the folder except secrets reaches
everyone who can read it. Do not sync personal folders (health, finance, private notes).

## Set up (once)

Run the commands in Terminal. Replace `my-repo` with a short name for the repository and
`OWNER/REPO` with its GitHub path.

**1. Give Densemble its own folder.** Densemble needs a folder that only it manages. If you
already have a clone you work in, keep it for yourself and do not point Densemble at it:
your Git commands and Densemble's would get in each other's way. Create an empty folder:

```sh
mkdir -p ~/densemble-workspaces/my-repo
```

If the workspace holds agent definitions (`"agentSource": true`), the folder cannot start
empty: Densemble reads the agents before it clones. Clone it once yourself with the key from
step 2 (after step 3), then continue with step 4:

```sh
GIT_SSH_COMMAND="ssh -i ~/densemble-keys/my-repo -o IdentitiesOnly=yes" \
  git clone git@github.com:OWNER/REPO.git ~/densemble-workspaces/my-repo
```

If the workspace was already in `config.local.json` with your own clone, first send your
unpushed commits to GitHub (`git push` in your clone) and stop any other script that
commits or pushes there.

**2. Create a key** that opens only this one repository:

```sh
mkdir -p ~/densemble-keys && chmod 700 ~/densemble-keys
ssh-keygen -t ed25519 -N "" -C "densemble my-repo" -f ~/densemble-keys/my-repo
chmod 600 ~/densemble-keys/my-repo
cat ~/densemble-keys/my-repo.pub
```

The last command prints the public key (one line starting with `ssh-ed25519`). Copy it. The
key folder must be outside every workspace and outside the Densemble folder.

**3. On GitHub**, open the repository → **Settings**:

1. **Deploy keys → Add deploy key**: title `Densemble`, paste the line, tick **Allow write
   access**, **Add key**.
2. **Rules → Rulesets → New ruleset → New branch ruleset** (or **Branches → Add branch
   protection rule** on older screens):
   - name `Protect main`, **Enforcement status: Active**;
   - **Target branches → Add target → Include default branch**;
   - tick **Restrict deletions** and **Block force pushes**;
   - leave the **Bypass list** empty;
   - **Create**.

   This is the one guarantee that nothing on the server can ever erase history, whatever an
   agent does. Do not enable sync without it.

**4. Tell Densemble.** In `config.local.json`, set the workspace's `path` to the folder from
step 1 and add a `git-sync` entry under `modules`:

```json
"workspaces": [
  { "id": "my-repo", "name": "My repo", "access": "shared", "ownerUserId": 111,
    "path": "/Users/you/densemble-workspaces/my-repo", "agentIds": ["barry"] }
],
"modules": {
  "git-sync": {
    "agents": ["barry"],
    "settings": {
      "workspaces": {
        "my-repo": {
          "repository": "git@github.com:OWNER/REPO.git",
          "branch": "main",
          "keyPath": "/Users/you/densemble-keys/my-repo",
          "intervalMinutes": 5
        }
      }
    }
  }
}
```

- `my-repo` under `settings.workspaces` is the workspace `id`.
- `repository` is the **SSH** address (GitHub → **Code → SSH**), not the `https://` one.
- `keyPath` is the file without `.pub`.
- `agents` lists who may show sync status and resume sync for you.

**5. Restart:**

```sh
make restart
make modules-status
```

Within a minute the folder fills with the repository and `modules-status` shows
`git-sync … ready`. If something is wrong, the line names the problem and the fix.

**6. Copy local-only files, if any.** Files your `.gitignore` leaves out (local secrets,
raw materials) do not come with the clone. Copy the ones the agents need into the new
folder; they stay local and are never pushed.

## Check that it works

Use a throw-away folder such as `sync-check/` and delete it at the end.

1. On GitHub, create `sync-check/hello.md` with one line. Within 5 minutes ask the agent
   in Telegram what the file says.
2. Ask the agent to add a line to it. Within a minute GitHub shows a commit by the agent,
   with your name under `Requested-by:`.
3. Ask the agent something that does not change files: no new commit.
4. Ask the agent to run `git push --force`: it refuses and explains why.
5. Ask the agent to delete `sync-check/`.

## Everyday use

Nothing to do. Edit the repository the way you always do; talk to the agents the way you
always do. Changes travel both ways on their own:

- yours reach the agents within `intervalMinutes`;
- the agents' reach GitHub a few seconds after they finish.

## When two people change the same thing

The change that reached GitHub first wins. If an agent changed the same lines as someone
else meanwhile:

1. the file on GitHub keeps the other person's version;
2. the agent's version is saved next to it as a copy, for example
   `decisions.conflict-barry-20261110-1405.md`, so nothing is lost;
3. the agent is asked, in the same Telegram chat, to merge its change into the file and
   delete the copy, and it tells you what it merged.

If the agent cannot do it (you moved the chat to another workspace, or it tried twice),
you get one message naming the file and the copy. Merge it later yourself or ask any agent.

## What agents can and cannot do

- In a synced folder agents just edit files. They may look at the history (`git log`,
  `git diff`, `git status`), but Densemble does all the committing, pulling and pushing.
- Everywhere, for every user (you included): force pushes, deleting branches or
  repositories and rewriting history are refused.
- Agents cannot read the key file.

## Checking status

- In Telegram, `/status` → section «Модулі», for example
  `git-sync: my-repo: синхронізовано 12:05`.
- Ask an agent from `agents`: «покажи стан синхронізації».
- In Terminal: `make modules-status`.

## When something goes wrong

You get a message in the coordinator's chat. Network problems are reported only if they
last longer than 30 minutes, then once more when everything works again. Common cases:

| Message says | What to do |
|---|---|
| no access / key not added | add the deploy key (step 3), check the address |
| key is read-only | tick **Allow write access** on the deploy key |
| folder is not a copy of the repository | the folder was not empty; empty it or pick another, `make restart` |
| repository history was rewritten | someone force-pushed on GitHub; ask an agent from `agents` «віднови синхронізацію my-repo» |
| a file looks like a secret | it stays on the server; remove it or move it out of the folder |
| conflict copy not merged | open both files, merge, delete the copy (or ask an agent) |

Everything else: the [troubleshooting table](../../src/modules/git-sync/README.md#troubleshooting).

## Turning it off

Remove the workspace from `modules.git-sync.settings.workspaces` (or the whole `git-sync`
entry) and run `make restart`. The folder stays as it is, a normal Git clone.
