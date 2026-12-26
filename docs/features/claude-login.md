# Claude login: long-lived token, alerts and the login button

The service's Claude Code signs in with a Claude subscription. This feature keeps that login from
dropping silently and lets a chosen person restore it from Telegram, with no SSH.

## Why the login used to drop

Claude Code 2.1.305 serialises its own token refresh. Before refreshing it takes
`<CLAUDE_CONFIG_DIR>/.oauth_refresh.lock`, then re-reads the tokens from disk. So several sessions
sharing one `CLAUDE_CONFIG_DIR` cannot reuse a rotated refresh token. When the server refuses a
refresh (`invalid_grant`), Claude Code clears the login file to
`refreshToken: ""`, `accessToken: ""`, `expiresAt: 0`. It leaves `refreshTokenExpiresAt` as it was,
so that date says nothing about whether the token still works. A refusal like this usually means
another holder outside the lock used the same refresh token, for example a copied
`.credentials.json`. `make doctor` reports a login file cleared this way as `CLAUDE_LOGIN_REVOKED`.

## Two login modes

| Mode | Config | Where the credential lives | Refreshes |
|------|--------|----------------------------|-----------|
| `file` (default) | no `oauthTokenSecret` | `<homePath>/.credentials.json` (`claude auth login`) | yes, by Claude Code |
| `token` | `claudeCode.oauthTokenSecret` | `secrets.local.json`, passed as `CLAUDE_CODE_OAUTH_TOKEN` | never; valid about one year |

Token mode is recommended for a server with several Claude bots. The token comes from
`claude setup-token`, needs a Claude subscription, is valid for one year and covers inference only.
Remote Control and Claude in Chrome do not work with it, so do not use token mode for bots in
`chromeAgents`. When the variable is set, Claude Code ignores the login file.

### Issuing and placing a token

1. The subscription owner runs `claude setup-token` on any computer, signs in in the browser and
   copies the printed `sk-ant-oat01-…` token. On the server itself, `make claude-login` (or
   `docker compose … run --rm densemble login claude`) runs `setup-token` once token mode is
   configured.
2. Put the token into the instance's `secrets.local.json`, e.g. `{ "claude": { "token": "sk-ant-oat01-…" } }`.
3. Set `"claudeCode": { …, "oauthTokenSecret": "claude.token" }` and restart once.
   `make doctor` must show `claude-login-mode: CLAUDE_AUTH_TOKEN`.

The secrets file is read again whenever a Claude Code process starts. A token replaced by hand
takes effect without a restart for new processes; idle processes pick it up after their idle release.

**Renewal:** about once a year, or when the alert below arrives. Issue a new token and replace the
value, or press the button.

## Alerts in Telegram

- At the first `CLAUDE_LOGIN_REQUIRED` the service writes to the owner and to everyone in
  `claudeCode.loginAlertUserIds` / `loginUserIds`. Each person gets it in a private chat they already
  have with one of the bots, preferably the coordinator's or a Copilot bot. The message goes out
  even during quiet hours.
- There is one message per failure. Its key is stored in `<runtimeDataPath>/claude-login.json`,
  so a restart does not repeat it. A reminder follows every 4 hours while the failure lasts.
- The first successful Claude turn, or a successful login from the button, sends
  «✅ Claude знову працює.»
- In `file` mode, while the login file still looks valid, a single failure may be a passing refresh
  contention. In that case the alert waits for a second failure. A cleared file, and any failure in
  `token` mode, alert at once.
- People chatting with a Claude bot see a neutral error: the owner has been told and the bot will
  answer again once the login is restored.

## The «Увійти в Claude» button

Shown only to people in `claudeCode.loginUserIds`, only in their own private chat. Presses from
anyone else, or from a group, are ignored.

1. Densemble starts the pinned engine under the service home (`CLAUDE_CONFIG_DIR = homePath`,
   no ambient tokens) in a terminal made by util-linux `script`. In `file` mode this is
   `claude auth login --claudeai`; in `token` mode it is `claude setup-token`.
2. The sign-in link arrives as a URL button. The person signs in and sends the code from the page
   as a plain message. The bot deletes that message at once and passes the code to the engine. The
   code never reaches the agent or the inbox.
3. `file` mode: success is checked with `claude auth status` (`loggedIn: true`). `token` mode: the
   new token is written to `<homePath>/densemble-oauth-token.json` (0600), because the secrets
   file is read-only in the container. It is never sent to the chat.
4. Idle Claude Code processes are restarted, so no service restart is needed. The person and the
   owner both learn the result: success, a refused code (codes are single-use and short-lived), or
   an engine failure.

Limits: one login at a time, 10 minutes, cancellable. The link, the code and the token never go to
logs or diagnostics. Linux only: on macOS use `make claude-login`. `make doctor` reports this as
`claude-login-alerts: CLAUDE_LOGIN_BUTTON_LINUX_ONLY`.

A minted token replaces the configured secret only while that secret is unchanged. Once someone
puts a new token into `secrets.local.json` by hand, the hand-placed token wins.

## Configuration

```json
"claudeCode": {
  "homePath": "/state/claude",
  "defaultModel": "claude-sonnet-5-5",
  "oauthTokenSecret": "claude.token",
  "loginAlertUserIds": [123456789],
  "loginUserIds": [123456789]
}
```

Each listed user needs a private binding with a bot they may use; otherwise the config fails with
`CLAUDE_LOGIN_USER_UNREACHABLE`. Full rules: [contracts](../contracts.md).

## Diagnostics (`make doctor`)

- `claude-login-mode`: `CLAUDE_AUTH_TOKEN` / `CLAUDE_AUTH_TOKEN_MINTED` / `CLAUDE_AUTH_FILE`, or
  `CLAUDE_LOGIN_REVOKED` / `CLAUDE_LOGIN_REQUIRED`.
- `claude-login-alerts`: the number of recipients and whether the button is available.
- `claude-authentication`: what the engine reports. With a token this only proves that a token is
  set. Whether the server accepts it shows on the first turn, which alerts on failure.

## Code and tests

- `src/agents/claude-auth.ts`: login mode, token resolution, the minted token, login-file state.
- `src/agents/claude-env.ts`: `CLAUDE_CODE_OAUTH_TOKEN` in the clean engine environment.
- `src/operations/claude-login.ts`: the PTY sign-in and `auth status`.
- `src/application/claude-login.ts`: alerts, reminders, the button and taking the code.
- `src/operations/doctor.ts`: `claude-login-mode`, `claude-login-alerts`.
- Tests: `tests/unit/claude-login.test.ts`, plus cases in `config.test.ts` and `login.test.ts`.
- Verified on 26.12.2026 in the Linux image against the real Claude Code 2.1.305 binary: the link
  is printed in both modes, and a refused code ends the sign-in at once. A full sign-in with a real
  account still has to be checked once by the subscription owner.
