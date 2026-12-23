# Content board for a team on a server — runbook for an AI agent

This file is written for an AI coding agent (Claude Code, Copilot CLI, Codex) with a shell on the
server where Densemble runs. The owner said something like "set up the content board on our server
so the team can sign in". When you finish, the board opens at `https://<domain>`, people sign in
with Google, and each person sees only the spaces the owner added them to.

You do the technical work: DNS (when you have access), HTTPS, the reverse proxy, Densemble's
configuration, the restart and the checks. The owner does only what cannot be automated: choose the
address, create the DNS record if you have no access to the DNS provider, create the Google OAuth
client and paste its secret into a file.

Mirror the owner's language. Every question comes with one or two lines on what it means for them
and what you recommend.

## Rules

- Secrets go only into Densemble's `secrets.local.json`. Never ask for a secret in chat, never print
  it, never write it literally into a command, log or commit. The Google **client ID** is not a
  secret; the **client secret** (`GOCSPX-…`) is.
- Do not break other sites on this server. If something already serves ports 80/443, stop and ask
  (see [step 3](#3-https-and-the-reverse-proxy)).
- Every step is idempotent: check first, do only what is missing.
- At every **Ask the owner** point, stop, say exactly what they need to do, and wait.
- If a check fails twice, stop and show the owner the error; see [When something fails](#when-something-fails).

## 0. Find out what is here

1. Densemble must already run on this server and answer in Telegram. If it does not, install it
   first by [INSTALL.md](../../../INSTALL.md) (in Docker; for a 24/7 server set `DENSEMBLE_UID/GID`).
2. Find how it runs, from the repository root:
   - **Docker**: `docker compose -f docker/compose.yaml ps` lists the `densemble` service. The
     configuration is `$DENSEMBLE_INSTANCE/config.json` and the secrets are
     `$DENSEMBLE_INSTANCE/secrets.local.json` (`DENSEMBLE_INSTANCE` is in `docker/.env`).
   - **Native** (systemd user unit `densemble`, see [platforms](../../../docs/platforms.md#native-linux)):
     the configuration is the `config.local.json` the unit starts with; the secrets file is the one its
     `secretsPath` names.
3. The server needs a public IPv4 address: `curl -4 -s https://ifconfig.me`. Note it as `SERVER_IP`.
   Check that you can use `sudo` (`sudo -n true` or ask the owner to run the sudo steps).

## 1. The address

**Ask the owner**: which address the board should have, e.g. `content.example.com`. Explain: a
subdomain of a domain they already own; it costs nothing extra; people will type or bookmark it.
Note it as `DOMAIN`.

## 2. DNS

`DOMAIN` needs an `A` record pointing to `SERVER_IP` (and `AAAA` to the server's IPv6 address if it
has a public one; otherwise no `AAAA` record).

- Check first: `dig +short A DOMAIN @1.1.1.1` (or `getent ahostsv4 DOMAIN`). If it already shows
  `SERVER_IP`, go to step 3.
- **Ask the owner** where the domain's DNS is managed (Cloudflare, the registrar, …):
  - **They do it**: give the exact record — type `A`, name = the subdomain part (e.g. `content`),
    value `SERVER_IP`, TTL auto. On Cloudflare set the proxy status to **DNS only** (grey cloud), so
    the server gets its own HTTPS certificate.
  - **You do it, Cloudflare**: ask them to create an API token (My Profile → API Tokens → Create
    Token → "Edit zone DNS", limited to this zone) and save it into a file you name, e.g.
    `~/.cf-dns-token` with `chmod 600`. Then, reading the token from the file:

    ```sh
    TOKEN_FILE=~/.cf-dns-token; ZONE=example.com; NAME=content.example.com; IP=SERVER_IP
    auth="Authorization: Bearer $(cat "$TOKEN_FILE")"
    zone_id=$(curl -s -H "$auth" "https://api.cloudflare.com/client/v4/zones?name=$ZONE" | python3 -c 'import json,sys; print(json.load(sys.stdin)["result"][0]["id"])')
    curl -s -X POST -H "$auth" -H "Content-Type: application/json" \
      "https://api.cloudflare.com/client/v4/zones/$zone_id/dns_records" \
      --data "{\"type\":\"A\",\"name\":\"$NAME\",\"content\":\"$IP\",\"ttl\":1,\"proxied\":false}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["success"])'
    ```

    When the record resolves, tell the owner they may delete the token file and revoke the token.
  - Another provider with an API the owner gives you access to: the same record through its API or CLI.
- Wait until `dig +short A DOMAIN @1.1.1.1` shows `SERVER_IP` (usually minutes; check every minute,
  give up after 30 and ask the owner).

## 3. HTTPS and the reverse proxy

The board listens only on the server's loopback (`127.0.0.1:4710`). **Caddy** serves `DOMAIN` over
HTTPS, gets and renews the certificate by itself, and passes requests on.

1. See what holds the web ports: `sudo ss -ltnp '( sport = :80 or sport = :443 )'`.
   - Nothing, or Caddy: continue.
   - nginx, Apache or another proxy: **stop and ask the owner**. Offer to add `DOMAIN` to that proxy
     instead (nginx: a `server` block with `proxy_pass http://127.0.0.1:4710;`,
     `proxy_set_header Host $host;`, `client_max_body_size 2g;`, `proxy_request_buffering off;`,
     a certificate from `certbot --nginx -d DOMAIN`). Never replace a working proxy.
2. Install Caddy if `caddy version` fails (Debian/Ubuntu, the official repository):

   ```sh
   sudo apt-get update && sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
   curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
   curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
   sudo apt-get update && sudo apt-get install -y caddy
   ```

   Other systems: https://caddyserver.com/docs/install.
3. Add the site to `/etc/caddy/Caddyfile`. If the file holds only the stock `:80 { … }` example,
   replace it; otherwise append the block and keep every other site:

   ```caddyfile
   DOMAIN {
       encode zstd gzip
       header Strict-Transport-Security "max-age=31536000"
       reverse_proxy 127.0.0.1:4710
   }
   ```

   Caddy keeps the `Host` header, which the board checks. Then
   `sudo caddy validate --config /etc/caddy/Caddyfile && sudo systemctl reload caddy`.
4. Open the ports: if `sudo ufw status` is active, `sudo ufw allow 80,443/tcp`. **Ask the owner** to
   open TCP 80 and 443 in the hosting provider's firewall too (Hetzner, AWS security group, …) if it
   has one.
5. Check: `curl -sI https://DOMAIN | head -1`. A `502` is right for now (the board is not listening
   yet); a certificate error means DNS or port 80 is not right yet (`sudo journalctl -u caddy -n 50`).

## 4. The Google OAuth client

**Ask the owner** to do this in a browser, signed in with their own Google account. Give them these
steps with `DOMAIN` filled in:

1. Open https://console.cloud.google.com, create a project (e.g. "Content board") or pick one.
2. **Google Auth Platform** (APIs & Services → OAuth consent screen) → Get started: app name (e.g.
   "Content board"), support email, audience **External**, contact email → Create.
3. **Audience** → **Publish app** → Confirm. The board asks only for name and email, so Google needs
   no review; the board itself decides who sees what. (In "Testing" only the listed test users, at
   most 100, can sign in: then every new person must be added there too.)
4. **Clients** → Create client → Application type **Web application**, name "Content board",
   **Authorized redirect URIs** → Add URI → `https://DOMAIN/auth/callback` (exactly, no slash at the
   end). No JavaScript origins needed. → Create.
5. They send you the **Client ID** (ends with `.apps.googleusercontent.com`) in chat; the **Client
   secret** goes into a file in the next step, not into chat.

## 5. The secret

Add a placeholder to Densemble's secrets file (step 0), keeping everything already there
(`python3` is on every Debian/Ubuntu server):

```sh
SECRETS=/path/to/secrets.local.json
python3 - "$SECRETS" <<'PY'
import json, os, sys
path = sys.argv[1]
with open(path) as f: data = json.load(f)
data.setdefault("modules", {}).setdefault("content", {}).setdefault("googleClientSecret", "PASTE_GOOGLE_CLIENT_SECRET_HERE")
with open(path, "w") as f: json.dump(data, f, indent=2); f.write("\n")
os.chmod(path, 0o600)
PY
```

**Ask the owner** to open that file and replace `PASTE_GOOGLE_CLIENT_SECRET_HERE` with the client
secret. Check without printing it:

```sh
python3 -c 'import json,sys; v = json.load(open(sys.argv[1])).get("modules", {}).get("content", {}).get("googleClientSecret", "")
print("secret: set" if v.startswith("GOCSPX-") else "secret: still missing")' "$SECRETS"
```

## 6. Densemble's configuration

**Ask the owner** for: the Google email they will sign in with (the board's owner), their name as
the team should see it, and which agents should work on the board (agent ids from the
configuration's `agents`, e.g. the team's content agent). Then set `modules.content` in the
configuration file (step 0), keeping the other modules and any existing content settings such as
`timeZone`, `database` and `backup`:

```json
"content": {
  "agents": ["<agent id>"],
  "settings": {
    "web": { "host": "0.0.0.0", "port": 4710, "publicUrl": "https://DOMAIN" },
    "auth": { "mode": "google", "clientId": "<client id>.apps.googleusercontent.com" },
    "owner": { "email": "<owner's Google email>", "name": "<owner's name>" },
    "timeZone": "Europe/Kyiv"
  }
}
```

- `web.host`: `0.0.0.0` in **Docker** (inside the container; [`docker/compose.content.yaml`](../../../docker/compose.content.yaml)
  publishes it on the host's `127.0.0.1` only); `127.0.0.1` when **native**.
- `owner.email` must be exactly the owner's Google address: whoever signs in with it is the owner.
- Existing data stays: spaces, posts and members already on the board are kept.
- Recommend a daily backup: `backup.directory` (in Docker a path under `/state`, e.g.
  `/state/backups/content`, then copied off the server, e.g. by the owner's backup of `state/`). The
  [README](README.md#backup-and-restore) explains restore.

## 7. Restart and check

- **Docker**: from the repository root, always with both files:

  ```sh
  docker compose -f docker/compose.yaml -f docker/compose.content.yaml up -d
  docker compose -f docker/compose.yaml exec densemble node /app/dist/main.js modules-status
  ```

  Tell the owner: from now on every `up`/`restart` of this instance names both files.
- **Native**: `systemctl --user restart densemble`, then `node dist/main.js modules-status --config <config>`.

`modules-status` must show `content` running. Then, from the server:

```sh
curl -s -o /dev/null -w '%{http_code}\n' https://DOMAIN/                          # 200
curl -s https://DOMAIN/api/me                                                     # {"ok":false,"code":"CONTENT_DENIED",…,"login":"/auth/login"}
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://DOMAIN/auth/login # 303 https://accounts.google.com/o/oauth2/v2/auth?…
```

## 8. First sign-in

**Ask the owner** to open `https://DOMAIN` and sign in with the owner's Google account. They should
see the board as its owner. Then, on the board (⚙ settings) or by asking the board's agent:

1. Create the space (kind **team** for a content team with approvals, **simple** for one person).
2. Add members by their **Google email** and mark who approves posts.
3. Permit the agents that work in the space and add its social accounts.

Each person then opens `https://DOMAIN` and signs in with that Google email. Someone signed in but not
added anywhere sees "Вас ще не додали до простору" with their email, to send to the owner.

Done: tell the owner the address, that members are added by Google email on the board, and that
removing a member takes effect at once.

## When something fails

| Symptom | What to do |
|---|---|
| Google: `Error 400: redirect_uri_mismatch` | The client's redirect URI must be exactly `https://DOMAIN/auth/callback`, and `web.publicUrl` exactly `https://DOMAIN` |
| Google: "Access blocked" / "has not completed the Google verification process" | The app is in Testing: publish it (step 4.3) or add the person as a test user |
| Board page «Не вдалося увійти» | The cause is on the page; `CONTENT_SIGNIN_FAILED` repeatedly → client ID or secret wrong (steps 4–5) |
| `421` / `{"code":"CONTENT_DENIED"}` on every page | The proxy changes the `Host` header, or `web.publicUrl` is not the address in the browser |
| Caddy `502` | Densemble is not listening: `modules-status`; in Docker check `web.host: "0.0.0.0"` and that both compose files were used (`docker compose … ps` shows `127.0.0.1:4710->4710/tcp`) |
| Certificate error | DNS does not point to `SERVER_IP` yet, port 80 is closed, or Cloudflare proxies the record (set DNS only) |
| `content` not running, `CONTENT_GOOGLE_SECRET_MISSING` | Step 5 |
| `content` not running, `CONTENT_SETTINGS_INVALID` | Step 6: `publicUrl` must be `https://` with no path; `clientId` must end with `.apps.googleusercontent.com`; `owner.email` is required |
| Docker: `port is already allocated` | Something on the host uses 4710: set `DENSEMBLE_CONTENT_PORT=4711` in `docker/.env` and `reverse_proxy 127.0.0.1:4711` in Caddy; `web.port` stays 4710 |
| Native: `CONTENT_PORT_BUSY` | Something else uses 4710: another `web.port`, and the same port in the Caddy line |
