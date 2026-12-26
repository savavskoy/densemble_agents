# Platforms and Docker

Densemble runs:

| Where | How | Background service |
|---|---|---|
| macOS on Apple Silicon | natively (as before) | LaunchAgent (`make install`, `make start`) |
| Linux (glibc, x64 or arm64) | natively | systemd user unit (`node dist/main.js service-unit`) |
| Any computer with Docker — macOS, Windows, Linux | the `docker/` image | the container's restart policy |

Native Windows, musl Linux (Alpine) and Intel Macs are not supported: Densemble refuses to start
there with `PLATFORM_UNSUPPORTED`. On Windows use Docker Desktop.

## What works where

| Feature | macOS native | Linux native / Docker |
|---|---|---|
| Telegram chats, Copilot, Claude Code and Cursor engines, `/stop`, `/model` | yes | yes |
| Voice messages, documents, photos, file export | yes | yes |
| Proactivity, multi-user workspaces, permissions | yes | yes |
| `doctor`, backup / restore, `modules-status` | yes | yes |
| Modules `recordings` and `reels` | yes | yes — the image ships whisper.cpp with its speech-detection tool, yt-dlp and fonts ([below](#recordings-and-reels-in-docker)) |
| System notifications | yes | — |

All the platform differences live in [`src/platform/`](../src/platform/); no other code checks the
operating system.

## An isolated instance in Docker

The container sees **only** what you mount: its configuration, secrets file, state folder, speech
models and your workspaces folder. It cannot see your home folder, your other files, your
personal Densemble or the Docker socket. Agents run as a normal user (never root), without Linux
capabilities, on a read-only filesystem. Densemble refuses to start as root
(`CONTAINER_ROOT_FORBIDDEN`) or with its state outside a mount (`CONTAINER_STATE_NOT_MOUNTED`), so
nothing is lost when the container is recreated.

### 1. Prepare `densemble-home`

Your own Densemble lives outside this repository, by default in `~/densemble-home`:

```text
densemble-home/
  instance/        config.json, secrets.local.json, state/
  workspaces/      one folder per workspace, e.g. family/
  voice-models/    ggml-small.bin for voice messages (optional)
```

```sh
mkdir -p ~/densemble-home/instance/state/{data,copilot,claude,home} ~/densemble-home/{workspaces,voice-models}
chmod -R 700 ~/densemble-home/instance
cp docker/config.container.example.json ~/densemble-home/instance/config.json
cp -R examples/simple-workspace ~/densemble-home/workspaces/family
```

- `config.json`: set `ownerId`, bots, bindings, agents. **Paths are container paths**: a workspace
  folder `family` is `/workspaces/family`; keep `/state/...`, `/config/...` and `/models/...` as in
  the example.
- `secrets.local.json` next to it: the bot tokens referenced by `tokenRef`. Use bots of their own:
  one Telegram bot cannot serve two instances.
- Workspaces hold the agents (`agent/agents`, `agent/skills`; start from
  [`examples/simple-workspace`](../examples/simple-workspace/README.md)). The workspaces folder may
  live elsewhere, e.g. in Documents. Voice: see [native setup → voice](native-setup.md#local-voice-and-media).

- Workspace Git sync (`git-sync` module): keep each repository key in the state folder, e.g.
  `instance/state/keys/kb-tech` (`chmod 600`), and use `/state/keys/kb-tech` as `keyPath`. The
  workspaces mount is writable, as sync needs; setup in
  [`src/modules/git-sync/README.md`](../src/modules/git-sync/README.md).

### 2. Point Docker at it

Create `docker/.env` (ignored by git):

```sh
DENSEMBLE_INSTANCE=/Users/you/densemble-home/instance
DENSEMBLE_WORKSPACES=/Users/you/densemble-home/workspaces
DENSEMBLE_MODELS=/Users/you/densemble-home/voice-models
# Linux hosts only — so files the agents create in the workspace stay yours:
# DENSEMBLE_UID=1000
# DENSEMBLE_GID=1000
```

On Windows use paths like `C:/Users/you/densemble-home/instance`. Several instances: a separate
`densemble-home`, another `.env` and `DENSEMBLE_NAME`.

### 3. Build, log in, check, start

From the repository root:

```sh
docker compose -f docker/compose.yaml build
docker compose -f docker/compose.yaml run --rm densemble login claude    # or: login copilot, login cursor
docker compose -f docker/compose.yaml run --rm densemble doctor
docker compose -f docker/compose.yaml up -d
docker compose -f docker/compose.yaml logs -f
```

`login copilot` prints a GitHub URL and a code; `login claude` prints a URL and asks for the code
shown after you sign in; `login cursor` opens a browser login and stores the minted key. Finish in
a browser on any device. The login is stored in the instance's `state/` and is separate from your
own Copilot, Claude and Cursor logins; it survives restarts and new images. Cursor needs a `cursor`
block whose `homePath` is on the state mount, for example `/state/cursor` (create that directory
before login). Setup and limits: [native setup → Cursor](native-setup.md#cursor).
For a server with several Claude bots, prefer a long-lived token over this refreshing login, and
let a trusted person restore a dropped login from Telegram:
[Claude login](features/claude-login.md). With `claudeCode.oauthTokenSecret` set, `login claude`
runs `claude setup-token` and prints a token to put into `secrets.local.json`.
Run `login` while the instance is stopped (`down`), because it takes the instance lock. The image
sets `DENSEMBLE_CONFIG=/config/config.json`, so container commands need no `--config`.

Update: `git pull`, then `build` and `up -d` again. Stop: `down`.

### Recordings and reels in Docker

The image has everything both modules run: `whisper-cli` and `whisper-vad-speech-segments`
(whisper.cpp v1.9.4) in `/usr/local/bin`, FFmpeg, the official yt-dlp release and Noto Sans for
subtitles (Cyrillic, Latin, á é í ó ú ñ ü ¿ ¡). What lives where:

| What | Host folder (`docker/.env`) | Container path |
|---|---|---|
| Speech models: `ggml-large-v3-turbo.bin`, `ggml-silero-v5.1.2.bin`, `speaker-segmentation.onnx`, `speaker-embedding.onnx`, `speaker-verification.onnx` | `DENSEMBLE_MODELS` (read-only) | `/models/…` |
| Recordings and their transcripts | a folder in a workspace, e.g. `workspaces/my-workspace/raw/recordings` (create it) | `/workspaces/my-workspace/raw/recordings` |
| Prepared videos and their reels | the reels folder, default `<workspace>/raw/reels` (created at start) | `/workspaces/my-workspace/raw/reels` |
| yt-dlp updated without a rebuild | `instance/state/data/tools/yt-dlp` | `/state/data/tools/yt-dlp` (`<runtimeDataPath>/tools`) |

A working configuration with both modules and an SMM agent (`smm-agent` with its own bot, allowed
to use reels) is [`docker/config.container.example.json`](../docker/config.container.example.json):

```json
"modules": {
  "recordings": {
    "agents": [],
    "settings": {
      "path": "/workspaces/my-workspace/raw/recordings",
      "modelPath": "/models/ggml-large-v3-turbo.bin",
      "vadModelPath": "/models/ggml-silero-v5.1.2.bin",
      "speakers": {
        "segmentationModelPath": "/models/speaker-segmentation.onnx",
        "embeddingModelPath": "/models/speaker-embedding.onnx",
        "verificationModelPath": "/models/speaker-verification.onnx"
      }
    }
  },
  "reels": { "agents": ["smm-agent"], "settings": { "folder": "/workspaces/my-workspace/raw/reels" } }
}
```

Keep `audio.whisperPath` at `/usr/local/bin/whisper-cli`: recordings finds the speech-detection
tool next to it. Leave `modules.reels.settings.ytDlpPath` unset: on Linux the default is
`/state/data/tools/yt-dlp` when that copy exists, else the image's `/usr/local/bin/yt-dlp`. `doctor`
then lists `module:reels`, `reels-folder`, `reels-yt-dlp` (with the path in use), `module:recordings`
and its model, `recordings-vad`, `recordings-vad-tool` and speaker lines.

**When YouTube starts refusing downloads** (`REELS_FETCH_FAILED`), update yt-dlp — no rebuild:

```sh
docker compose -f docker/compose.yaml run --rm densemble tools update-yt-dlp
docker compose -f docker/compose.yaml restart   # only the first time, so the service switches to the copy in /state
```

The first run copies the image's yt-dlp to `/state/data/tools/yt-dlp`; every run lets yt-dlp
update itself (it checks the release's checksums) and prints the version. The copy is in the
state folder, so it survives restarts and new images. Natively on Linux the same command is
`make yt-dlp-update`; on macOS it is `brew upgrade yt-dlp`.

YouTube may refuse server (datacenter) addresses whatever the yt-dlp version: the video is then
reported unavailable. Put the video file into the workspace and prepare that file instead.

### What is and is not isolated

- Isolated: every host path that is not mounted, other instances, your own engine logins.
- Not isolated: whatever you mount (agents can read and change every workspace in the workspaces
  folder and read the secrets file, exactly as natively; `private`/`shared` workspace access is
  enforced by Densemble, not by the container); outgoing network access (agents can reach the internet);
  the host administrator, who can read everything the container uses.
- The bots answer only while the computer is awake and Docker runs. For 24/7, move the instance to
  a server (below).
- The content board for a team on a server (Google sign-in, HTTPS): the runbook
  [`src/modules/content/DEPLOY.md`](../src/modules/content/DEPLOY.md) and the port override
  `docker/compose.content.yaml`.

## Moving an instance to another machine

**Whole instance (simplest).** Stop it (`down`), copy `densemble-home` — config, secrets, the
entire `state/`, workspaces and voice models — to the new machine, set `docker/.env` there and
`up -d`. Conversations, proactive items, Claude Code histories and engine logins all come along.
On a Linux host set `DENSEMBLE_UID/GID` and make the copied `state/` owned by that user.

**Backup and restore** (also between Docker and native installs). Backups hold conversations,
proactive items, media and Copilot histories, but deliberately **no engine logins**:

1. Old machine: `down`, then
   `docker compose -f docker/compose.yaml run --rm -v /path/to/backups:/backup densemble backup --target /backup/team-1`.
2. New machine: config, secrets, workspaces and voice models in place, an empty `state/` as in step 1.
3. The same command with `restore --target /backup/team-1`, then `login`, `up -d`.

A backup restores on any supported platform, natively or in Docker.

## Native Linux

Install Node 24 (`.nvmrc`), `ffmpeg` and `whisper-cli` (for recordings and reels also
`whisper-vad-speech-segments` next to it, `lsof`, `fonts-noto-core` and the official yt-dlp release in
`/usr/local/bin/yt-dlp`, updated with `make yt-dlp-update`), then as on macOS: `npm ci`, `npm run build`,
`node dist/main.js login copilot --config config.local.json` (or `make copilot-login` /
`make claude-login`; stop the service first, the login takes the instance lock), `doctor`, `start`. Point
`audio.*Path` at `/usr/bin/ffmpeg`, `/usr/bin/ffprobe` and your `whisper-cli`. For a background
service:

```sh
mkdir -p ~/.config/systemd/user
node dist/main.js service-unit --config "$PWD/config.local.json" > ~/.config/systemd/user/densemble.service
systemctl --user daemon-reload && systemctl --user enable --now densemble
loginctl enable-linger "$USER"   # keep it running after logout
```

Densemble never installs the unit itself.
