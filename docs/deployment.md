# Deployment

veldr runs on one host (your laptop inside the desktop app, or an always-on Linux/macOS host as a headless hub) and reaches its machines over ssh; nothing listens on TCP on the machines, and nothing on a hub until an administrator publishes it.

- [Headless hub (CLI)](#headless-hub-cli)
- [Desktop app](#desktop-app)
- [Remote mode (hublink)](#remote-mode-hublink)
- [Self-hosting Cloud & Mobile PWA on Cloudflare](#self-hosting-cloud--mobile-pwa-on-cloudflare)
- [Air-gapped networks](#air-gapped-networks)
- [Running as a service](#running-as-a-service)
- [Upgrading](#upgrading)
- [Several hubs and development builds](#several-hubs-and-development-builds)
- [Files](#files)
- [Remote resources](#remote-resources)

## Headless hub (CLI)

```bash
curl -fsSL https://veldr.app/cli/install.sh | sh   # into ~/.local/bin; `sh -s -- --version vX.Y.Z --bin-dir DIR` to choose
veldr                                              # the hub (`veldr serve`)
```

The installer checks the archive and the executable against the release's `SHA256SUMS` and installs the hub's executable only; the hub downloads its optional local AI runtime itself when asked to in its settings. To build from source, run `scripts/build.sh` and start `dist/packages/veldr-$(scripts/platform.sh)/veldr`.

Releases are for Linux (amd64 and arm64, each for glibc and for musl) and macOS (amd64 and arm64). On Windows the hub runs only inside the [desktop app](#desktop-app). The executable is its own platform's machine build too; machines of other platforms get theirs from the release ([air-gapped networks](#air-gapped-networks)).

Nothing is installed on machines beforehand: add them with **Add Machine…**, or for one run with `--ssh`. The hub runs OpenSSH with your `~/.ssh/config` in BatchMode. A machine that needs a password, a key's passphrase, a one-time code or a host-key confirmation shows **Sign in…**, which asks for it and leaves the login in an ssh ControlMaster that later connections reuse; this needs OpenSSH 8.4 or later on the hub's host, and ControlMaster support, which Windows' OpenSSH lacks ([Windows](#windows)). **Remember this password** keeps the secret in the [variable vault](features/30-variable-vault.md), which signs in with it while the vault is unlocked.

## Desktop app

The desktop app is the web UI in an Electron window with a hub of its own ([16](features/16-desktop-packaging.md)): a DMG or zip for macOS (Apple Silicon and Intel), a setup for Windows (x64), a deb or AppImage for Linux (x64 and arm64). Before the first launch check the file against the release's `SHA256SUMS` (`shasum -a 256 -c SHA256SUMS --ignore-missing`; on Windows `Get-FileHash`) and, for a public repository, its provenance (`gh attestation verify <file> --repo <owner>/<repo>`). There are no automatic updates ([upgrading](#upgrading)).

The app's hub listens on nothing until an administrator publishes it ([remote mode](#remote-mode-hublink)). Its instance is `desktop` in the default namespace ([39](features/39-nodes.md)): it keeps its settings, machines, vault and database in `~/.veldr/`, as `veldr` run without `--instance` does, so only one of the two runs on a computer at a time, and on every machine it shares the terminals and chats of that namespace's hubs. Quitting the app stops its hub; the machines' terminals keep running. Program windows are those of remote Linux machines.

To build the installers yourself, run `make desktop-dist` on the system they are for ([CONTRIBUTING.md](../CONTRIBUTING.md); signing and notarization: [RELEASING.md](../RELEASING.md)). Where it keeps its files: [files](#files); development copies: [several hubs and development builds](#several-hubs-and-development-builds).

### macOS

Drag the app into Applications. A release without a Developer ID signature is signed ad hoc, and Gatekeeper refuses its first launch: allow it once with Control-click → **Open** (macOS 14 and earlier), **Open Anyway** under System Settings → Privacy & Security (macOS 15 and later), or `xattr -dr com.apple.quarantine /Applications/veldr.app`.

**Full Disk Access.** macOS keeps programs out of other apps' data and asks before they open Desktop, Documents, Downloads or external disks. Grant it to the app (file browser, transfers, VS Code) and to the program the terminals run under, which macOS holds responsible for them: `~/.veldr/hosts/<host>/pty-holder`, or `hc/herdr-core` beside it where herdr-core is the terminal core. **Settings › Terminal › Permissions** shows both and opens System Settings. A grant applies to processes started afterwards (reopen the app, restart the terminal service, open new terminals) and is tied to the program's signature: an ad hoc signed app after each update, and the `pty-holder` after a release that changes it, need it again.

Started from Finder or a desktop launcher, the app runs no shell startup files: its hub's `PATH` is the launcher's plus `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and the system's directories (on Linux too).

### Windows

The app needs Windows' OpenSSH Client (installed by default on Windows 10 1809 and later and on Windows 11). The setup is unsigned: at SmartScreen choose **More info** → **Run anyway**. It installs per user, without administrator rights.

The hub there has no local machine and reaches SSH machines only (a WSL distribution running an ssh server can be added as one). Windows' ssh has no ControlMaster, hence no **Sign in…**: before adding a machine, accept its host key into the hub's own known hosts (the hub's ssh does not read yours) and put a key with a passphrase into the ssh agent, then **Retry** the machine.

```powershell
ssh -F "$env:USERPROFILE\.veldr\ssh_config" user@host   # once: accept the host key, then exit
# once, in a PowerShell run as administrator: start Windows' ssh agent with the system
Get-Service ssh-agent | Set-Service -StartupType Automatic; Start-Service ssh-agent
ssh-add                  # adds ~/.ssh/id_* to the agent
```

Notifications come from the installed app only (its Start menu shortcut carries the app id).

### Linux

```bash
sudo apt install ./veldr-<version>-linux-amd64.deb   # or -linux-arm64.deb
```

The deb installs into `/opt/veldr/`, adds the `veldr` command and a desktop entry, and on Ubuntu 24.04 and later the AppArmor profile Chromium's sandbox needs. The AppImage needs FUSE 2 (`libfuse2`, `libfuse2t64` on Ubuntu 24.04) and cannot start Chromium's sandbox under Ubuntu 24.04's AppArmor: use the deb there (the app never runs with `--no-sandbox`). Notifications need a notification daemon on the session bus.

## Remote mode (hublink)

A hub binds no TCP port and serves no browser UI by default. An administrator publishes it in **Settings › Remote Access** (the `remote.*` settings, [reference](reference.md#settings)), the same for `veldr serve` and the desktop app's hub, without a restart; devices then pair with it and talk to it over Noise IK end to end ([46](features/46-remote-mode.md)). The guardrails and threat model are in [SECURITY.md](../SECURITY.md).

- **SSH** (Linux and macOS; a Windows hub publishes over WSS or the Cloud). A headless hub always listens on `<run>/client.sock` (`0600`), the desktop app's while `remote.ssh` is on. A desktop app pairs over your SSH login; on the hub's host `veldr pair` and `veldr devices` pair, list and revoke devices, and `veldr pair` for `owner` makes `owner` an administrator again if the grants lock you out. Give someone who should not get a shell a restricted key (**Settings › Remote Access** shows the line for this hub):

  ```text
  command="veldr dial --instance X",restrict ssh-ed25519 AAAA...
  ```

  Such a device can only pair, with a pairing code or by a request an administrator approves in **Settings › Remote Access**.

- **WSS** (devices without SSH, such as the Mobile PWA). `remote.wss.listen` or `veldr serve --wss-listen <host:port>` serves `/hublink` over TLS. A phone's browser accepts only a certificate its system trusts: give one with `remote.wss.cert` and `remote.wss.key` (`--wss-cert`, `--wss-key`); the hub watches the files and restarts the endpoint with a renewed certificate (WSS sessions reconnect once). Without one the hub serves its own self-signed certificate, which desktop apps pin and browsers refuse. Name the interface (`127.0.0.1:8443` behind a reverse tunnel or VPN, `0.0.0.0:8443` for the LAN) and open only that port; on macOS and Windows the system firewall asks once. A flag fixes the setting (`--wss-listen=` keeps the endpoint off).

  ```bash
  veldr serve --wss-listen 0.0.0.0:8443 --wss-cert /etc/veldr/hub.crt --wss-key /etc/veldr/hub.key
  ```

  On a tailnet, `tailscale cert hub.tail1234.ts.net` writes a certificate and key browsers trust for the host's name: give them to the hub, listen on the Tailscale address or every interface, and put `hub.tail1234.ts.net` in `remote.wss.advertise` so that pairing offers name it. Renew it by running `tailscale cert` again from a timer.

- **Cloud** (phones across NATs, lock-screen notifications): set `remote.cloud.url` (or `--cloud-url`, `VELDR_CLOUD_URL`), **Sign in to Cloud** and turn on **Publish to Cloud** ([self-hosting](#self-hosting-cloud--mobile-pwa-on-cloudflare)).

**Pair a Device** in **Settings › Remote Access** offers a Cloud QR code (phones, while the hub is published to a Cloud) or a one-time pairing code (`veldr-pair:…`: desktop apps over SSH or WSS, phones over a trusted WSS endpoint); both live 5 minutes, and the administrator confirms after comparing the key fingerprint both screens show.

What a paired device's user may do comes from the grants in **Settings › Remote Access › Users & Access** ([08](features/08-web-access-and-security.md)), never from a flag. A new hub database grants every user `admin`: set up users and grants before pairing anyone else's device.

`veldr serve --audit-log FILE` records security-relevant events as JSON lines and never rotates the file: rotate it with the system's tools (the hub appends by path, so moving the file away starts a new one). The desktop app's hub keeps its own `~/.veldr/audit.log`, rotated at 5 MiB.

## Self-hosting Cloud & Mobile PWA on Cloudflare

The Cloud (`cloud/`, a Cloudflare Worker with a D1 database and a Durable Object per hub) signs users in, lets phones reach a hub across NATs over WebRTC and relays lock-screen notifications; the Mobile PWA (`mobile/`) is static files. Neither the hub nor the PWA carries a Cloud URL. The committed Wrangler configurations are templates (`scripts/check.sh` keeps them free of account IDs and domains): your deployment's settings go to the git-ignored `cloud/wrangler.local.toml`, `mobile/wrangler.local.toml` and `mobile/public/config.json`, which the `make` targets below write from the environment, and the secrets to `wrangler secret put`. Every variable and secret is described in [cloud/README.md](../cloud/README.md); other static hosts for the PWA in [mobile/README.md](../mobile/README.md).

Before you start:

- **Domains.** Put the Cloud and the PWA on two hostnames of one registrable domain whose DNS Cloudflare manages, such as `cloud.example.com` and `mobile.example.com` (`COOKIE_DOMAIN=example.com`): the PWA signs in with the Cloud's `SameSite=Lax` session cookie, which domains on the Public Suffix List (`*.workers.dev`, `*.pages.dev`) cannot share across subdomains. Deploying attaches each hostname to its Worker as a custom domain.
- **Account and tools.** Run `make deps`, then `pnpm -C cloud exec wrangler login` (the PWA deploys with the same Wrangler). If the login reaches several Cloudflare accounts, export `CLOUDFLARE_ACCOUNT_ID=<id>`; never commit an `account_id`.
- **Plan.** D1, SQLite-backed Durable Objects, Static Assets and Cron Triggers work on the Workers Free plan. Queues are optional: without one, push messages are sent inline.

Then, from the repository root:

1. **Create the Cloud's resources and configuration.** This creates the D1 database (`veldr-cloud`, or `CF_D1_NAME`) and the push queue (`SKIP_PUSH_QUEUE=1` for none) and writes `cloud/wrangler.local.toml`; for a database you already have, run `make cloud-cf-config` with `CF_D1_ID=<uuid>` and the same variables instead.

   ```bash
   CF_DOMAIN=cloud.example.com PUBLIC_URL=https://cloud.example.com COOKIE_DOMAIN=example.com \
   CORS_ALLOWED_ORIGINS=https://mobile.example.com VAPID_SUBJECT=mailto:admin@example.com \
   make cloud-cf-init
   ```

2. **Store the secrets.** `make cloud-cf-secrets` generates and uploads `APP_SECRET` (keep it across deploys) and `BOOTSTRAP_SECRET` (printed once: note it), and with `WITH_VAPID=1` (or at its prompt) the VAPID keys, without which there are no lock-screen notifications; `WITH_TURN=auto` adds a coturn secret.
3. **Create the database's tables and deploy**, then check that the Worker answers. `make cloud-deploy` builds the account portal and deploys the Worker with its Durable Object, assets, cron trigger and queue.

   ```bash
   (cd cloud && pnpm exec wrangler d1 migrations apply DB --remote --config wrangler.local.toml)
   make cloud-deploy
   curl -fsS https://cloud.example.com/health
   curl -fsS https://cloud.example.com/api/info
   ```

4. **Create the first administrator** at `https://cloud.example.com/setup` with the `BOOTSTRAP_SECRET`; `/setup` locks once an administrator exists. Single sign-on through an OIDC provider is optional ([cloud/README.md](../cloud/README.md)).
5. **Set up TURN** unless every phone reaches the hub through a cone NAT: STUN alone does not get through symmetric NATs, cellular carriers or client-isolated Wi-Fi, where phones that connect at home time out (`rtc_connect_timeout`). Use Cloudflare Realtime TURN or your own coturn ([NAT traversal](../cloud/README.md#nat-traversal)); running hubs pick it up without a redeploy.
6. **Deploy the PWA.** `make mobile-cf-config` writes `mobile/wrangler.local.toml` and `mobile/public/config.json` (`WORKER_NAME` renames the Worker, `WORKERS_DEV=1` keeps its `*.workers.dev` address beside the custom domain); `make mobile-deploy` builds the PWA and deploys it as static assets. Check that `config.json` names the Cloud and that the page's `Permissions-Policy` allows `camera=(self)`, which the QR scanner needs. Without `CLOUD_URL` the configuration is `{}`: the PWA has no Cloud sign-in and pairs only with hubs over a browser-trusted WSS endpoint, without lock-screen notifications.

   ```bash
   MOBILE_DOMAIN=mobile.example.com CLOUD_URL=https://cloud.example.com make mobile-cf-config
   make mobile-deploy
   curl -fsS https://mobile.example.com/config.json
   curl -fsSI https://mobile.example.com/ | grep -i '^permissions-policy:'
   ```

7. **Connect a hub.** It needs the WebRTC helper `veldr-rtc` beside its executable, which the release archives and the desktop app carry and `install.sh` installs (`VELDR_RTC_BIN` names another). In **Settings › Remote Access** set `remote.cloud.url` to `https://cloud.example.com` (or start the hub with `--cloud-url`), **Sign in to Cloud** (approve the code at `https://cloud.example.com/device`) and turn on **Publish to Cloud**.
8. **Pair phones.** Open `https://mobile.example.com` (on iOS and iPadOS 16.4 and later, add it to the Home Screen and open it from there to get notifications), sign in, scan the hub's **Pair a Device › Cloud QR** code and confirm the fingerprint on the hub. Lock-screen notifications are switched on per hub in the phone's menu; they reach only phones paired through the Cloud ([53](features/53-mobile-pwa.md#notifications)).

To update, apply new D1 migrations and run `make cloud-deploy`, and run `make mobile-deploy`; phones pick up the new PWA when the page is reloaded or the Home Screen app is closed and reopened. Live logs: `cd cloud && pnpm exec wrangler tail --config wrangler.local.toml`.

### Testing on real phones

Mobile browsers allow WebCrypto, Service Workers, Web Push and the camera only in a secure context, so phones need HTTPS even against a development Cloud. `make dev-cloud` runs a local Cloud on `:8787` (or `make dev-cloud-worker` the real Worker, with `APP_SECRET` and `BOOTSTRAP_SECRET` in `cloud/.dev.vars`) and `make dev-mobile` the PWA on `:5175`; point a hub at it with `remote.cloud.url = http://127.0.0.1:8787`, and reach it from a phone through Tailscale Serve (`tailscale serve https / http://127.0.0.1:8787`), a Cloudflare Tunnel (`cloudflared tunnel --url http://127.0.0.1:8787`), or a Worker preview with a D1 database of its own (`CF_PREVIEW_D1_ID` when running `make cloud-cf-config`, then `make cloud-preview`).

## Air-gapped networks

Machines need no internet access ([09](features/09-air-gapped-installs.md)):

- **Machine builds.** A machine that lacks its build downloads its platform's archive from the hub's release itself (curl or wget; `machines.download` or `--machine-download=false` turns this off), else the hub uploads it over ssh from `--agent-dir`, its cache, its own executable (a machine of its platform) or its own download. Either way it is checked against the release's `SHA256SUMS`, which the hub fetches over its own HTTPS (through `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) or, when it cannot reach the release, through the machine over `ssh -W`, which the machine's sshd must allow (`AllowTcpForwarding`).
- **code-server and its extensions** are resolved on the hub's host and uploaded (`codeServer.install`, or `--code-server-install`, lets machines download them or use an installed code-server instead, falling back to the upload; a change applies when code-server next starts).
- **Claude Code's chats** need Anthropic's Agent SDK, which no executable carries: a machine downloads the pinned version from the npm registry itself, else the hub uploads it.
- The AI usage plugin asks the AI providers from the machines and reports the failure offline.

A hub that reaches the internet thus serves machines that do not. When the hub's host is offline too, prepare a bundle on a connected computer:

```bash
veldr fetch-assets ./bundle                          # code-server and extensions, all platforms
veldr fetch-assets --platforms linux-amd64 ./bundle  # only what you need
curl -fsSL -o ./bundle/claude-agent-sdk-0.3.322.tgz \
  https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-0.3.322.tgz
```

The Agent SDK's file is the version your release pins (a chat that cannot get it names the file). Carry `./bundle` over, with a directory holding the release's `SHA256SUMS` and the archives (`veldr-<os>-<arch>[-musl].tar.gz`) of the machines' platforms, and start:

```bash
veldr --offline --seed-dir ./bundle --agent-dir ./release
```

`--code-server-url`, `--extension-url` and `--npm-registry` point at mirrors instead. Machines get these URLs on their command lines, so they carry no credentials: seed the files of a mirror that needs them. Git Graph's license restricts redistribution: do not publish bundles containing it.

## Running as a service

The service runs as the user who owns the ssh keys. macOS (launchd), `~/Library/LaunchAgents/app.veldr.plist`, with the executable's absolute path:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>app.veldr</string>
  <key>ProgramArguments</key><array>
    <string>/Users/you/.local/bin/veldr</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardErrorPath</key><string>/tmp/veldr.log</string>
</dict></plist>
```

Linux (systemd user unit), `~/.config/systemd/user/veldr.service`, enabled with `systemctl --user enable --now veldr`:

```ini
[Unit]
Description=veldr

[Service]
ExecStart=%h/.local/bin/veldr
Restart=on-failure
# Stop only the hub (see below).
KillMode=process

[Install]
WantedBy=default.target
```

The hub starts the local machine's node in a session of its own, but under systemd the node, its terminals and the ssh ControlMasters stay in the unit's control group: `KillMode=process` keeps them running when the unit stops or restarts, so the local machine's terminals survive and machines that needed an interactive sign-in reconnect without one. Run `loginctl enable-linger <user>` too, so that the user's service manager and `/run/user/<uid>`, where the sockets live, stay after the last login session ends.

## Upgrading

Install the newer desktop app over the old one, or run the installer again and restart a headless hub. Machines take the new build at their next connection: its node takes over from the older one, whose terminals keep running ([39](features/39-nodes.md)); builds unused for 14 days are removed. A chat host of another build keeps serving while a chat runs; once none does, **Restart Chat Host** in the Chats panel replaces it, and the chats go on with their sessions at their next message.

## Several hubs and development builds

Hubs of one namespace (`--node-instance`, by default `--instance`) on different hosts share the machines' nodes, terminals and chats, as tmux clients share a server ([39](features/39-nodes.md)); each keeps its own settings, keybindings, machines, vault, grants and database on its own host. Hubs of different namespaces share only the machines' builds. A namespace has one hub on a host ([architecture](architecture.md#product-model)): the desktop app and `veldr` without `--instance` both use `~/.veldr/`, so while one runs the other does not start. Give a hub that must stay apart its own `--instance` (state in `~/.veldr-<instance>`).

Development runs use instance `dev` (`make dev-desktop`, `make dev-hub`, [AGENTS.md](../AGENTS.md)). A packaged copy runs isolated beside the installed app with `VELDR_DESKTOP_DEV` (`1` for `dev`, or a name other than `desktop`) and its own `--user-data-dir`; on macOS start its executable (`veldr.app/Contents/MacOS/veldr`), since `open` activates the running copy. Stop a named instance's terminal core (**Stop Terminal Service (Ends All Terminals)…** in the machine's menu) before removing its `~/.veldr-<name>/`.

## Files

Each computer keeps veldr's state in its user's home; [reference](reference.md#files-and-directories) lists every file.

**The hub's host.** The data directory `~/.veldr[-<instance>]/` (on Windows `%USERPROFILE%\.veldr[-<instance>]\`) holds what to back up:

- `settings.json`, `keybindings.json`, `machines.json`, `web-apps.json`;
- `vault.json`, encrypted under its passphrase;
- the hub database `hub-<host>.db`: users and grants, paired devices, whiteboards, agent collaboration (copy it while the hub is stopped);
- `hub-identity.json`, the hub's key: without it every paired device must pair again;
- the AI providers' `ai-providers.json` and `ai-credentials.json`, the database viewer's `databases.json`, `databases-credentials.json` and the `databases.key` that seals them;
- `collab-config/` (the managed agent configuration's Git repository) and `deps-overrides.json`;
- `known_hosts`, the host keys the hub's ssh trusts (its own, apart from `~/.ssh/known_hosts`): keys are added when an administrator trusts them in a sign-in and removed in Settings › Machines; losing it means confirming each machine's key again.

`ai-credentials.json`, `databases.key`, `hub-identity.json`, `hub-wss.json` (the WSS endpoint's own certificate) and `hub-cloud.json` (the Cloud sign-in) are secrets; keep their backups as such. `~/.veldr/cache/` and `veldr/` in the user cache directory (`~/Library/Caches`, `~/.cache`, `%LocalAppData%`: code-server downloads, local AI models and runtime) cost only downloads to lose.

A data directory can hold several hub databases of one computer made under different host names: the hub uses the one written last and logs the others, leaving them alone. To use another, stop the hub and its nodes (`veldr node stop`) and move the unwanted files out of the data directory ([40](features/40-shared-homes.md)).

**The desktop app.**

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| The app | `/Applications/veldr.app` | `%LOCALAPPDATA%\Programs\veldr-desktop\` | `/opt/veldr/` (deb), or the AppImage |
| Electron profile | `~/Library/Application Support/veldr-desktop/` | `%AppData%\veldr-desktop\` | `~/.config/veldr-desktop/` |

The Electron profile holds the paired hubs, this device's key, the vault's unlock key and the pages' storage. Removing it forgets the paired hubs (pair again) and the vault's unlock key (turn Touch ID or Windows Hello on again in the vault's settings). Uninstalling removes only the app.

**Machines.** In `~/.veldr[-<instance>]/` on each machine, the chat journal (`chat-<host>.db`), the terminal core's database (`termcore-<host id>.db`) and the machine database (`machine-<host>.db`: terminal history, AI usage cache) hold state; builds, code-server, helpers and logs are installed again when needed. To remove an instance from a machine, stop its terminal core first (**Stop Terminal Service (Ends All Terminals)…**, or `veldr node stop --terminal-core --instance <name>` there), then delete its directory. herdr-core keeps its own state in `~/.local/state/herdr-core/` until you remove it. On a home several hosts share, each host's files carry its host id, and another host's go after the retention below ([40](features/40-shared-homes.md)).

## Remote resources

What veldr starts or writes, its owner, what ends it and how long its files stay (AGENTS.md rule 6; the reasoning is in [10](features/10-remote-resource-lifecycle.md)). Limits and defaults are the code's and [reference](reference.md)'s. `<data>` is `~/.veldr[-<instance>]` on the machine, `<host>` the host's key, `<run>` the namespace's runtime directory on the host ([files](reference.md#files-and-directories)).

### Processes and connections

On machines:

- **Node** (`veldr node`, one per namespace and host): started by a hub when none answers; ends 15 s after its last client, on `veldr node stop`, once a newer build's node took over and its sessions moved (at most 10 minutes), or once its executable is removed. Log `<data>/hosts/<host>/node.log`, 1 MiB and one old file.
- **A hub's connection** (one per hub and machine): ends with its ssh session or socket connection; keepalives end a dead one. With `machines.transport` `auto` or `quic` on a direct SSH host, QUIC helpers on both sides carry it: the machine's listens on one ephemeral UDP port only until the hub connects or a short deadline passes, both exit with the session, and any failure stays on ssh.
- **Terminal core** (`<run>/hc.sock`): the node's own, with one detached `pty-holder` per terminal, or herdr-core as a user service; it outlives node and hub and ends only when stopped (**Stop Terminal Service (Ends All Terminals)…**, `veldr node stop --terminal-core`) or with the machine. A `pty-holder` ends with its program, when killed, when the core stops, or within 30 s once nobody is attached and its socket is gone (its run directory removed), since no node could reach it again. The exit it leaves for a node that comes back (`<run>/pty/<addr>.exit`) goes once a node knows of it, and every one when a node of the core starts; a `machine.exec`'s (`<run>/pty-exec/`) goes with the exec, or 10 minutes on when the node did not see it end.
- **Terminals**: owned by the layout; end when their pane, tab or workspace closes (after the undo time), when killed, when their program exits or when the core stops. They outlive pages, hub and node.
- **Chat host** (`veldr chat-host`, a hidden terminal, one per instance and machine): started by a chat request or a page's subscription when none serves, never for a viewer; exits after 60 s with no agent and no connection, with the terminal core, or when a newer build asks it to make way while no chat works. Log `<data>/chat-host-<host>.log`, 1 MiB and one old file.
- **Chat agents** (`claude`, `codex app-server`, ACP agents; side chats are chats too): each in its own process group under the chat host; ended after `chat.idleStopMinutes` idle, beyond `chat.maxLive`, on close, archive, delete or handoff, and with the host. A killed host's groups are on record in `<run>/chat-agents/`: the next host, or the node's housekeeping, ends each one that is provably still that group and leaves anything else alone. The host's short runs (listing and importing sessions, model lists) are bounded in number and time.
- **Collaboration MCP servers** (`veldr collab-mcp`): children of a collaborating chat's agent, ending when it closes their stdin; stopping a workspace's collaboration stops the agents that agents started there ([47](features/47-agent-collab.md)).
- **Vault MCP servers** (`veldr mcp`): started by coding agents' CLIs, never by veldr; exit when their stdin closes. A `run_with_env` command runs in a process group of its own, killed at `vault.runTimeout`, on cancel or with the server.
- **code-server**: started on first VS Code use and owned by the node; stops after `--code-server-idle` without connections from any hub, with the node, on **Stop VS Code** or when VS Code is turned off, and exits by itself after an hour without connections.
- **Program windows** (remote Linux machines with the GUI on): Xvfb or Xwayland in its own session, exiting a minute after its last client; the GUI helper's window manager, a child of the node that exits when its last hub leaves; the display keeper, holding the display while the terminal core runs; one video encoder per window sent as video, kept a minute after its stream ends; one System V shared memory segment (0600), marked for removal once attached.
- **Downloads by the machine** (its build, code-server or the Agent SDK with curl or wget; `apt-get download xvfb`): bounded in time and size; a partial file is removed.
- **Commands of features**: `git` (one per request in its own process group, killed at its timeout or when the request ends; `gc.autoDetach=false`, so nothing runs on in the background), `rg` for Project Search (killed after 30 s, at its match limit or when the request ends), the AI usage plugin's `security`, `ps` and `lsof`, `agy -p /usage` only with `usage.antigravityCli` (killed after 20 s), the macOS Full Disk Access check (one short `/bin/sh` through the terminal core), **Reveal in Finder**. Each is bounded per machine.
- **Streams, watches and threads in the node** (terminal streams, agent detection and session finders, file and Git watches, folder reads and walks, terminal history captures, port probes, the readers of agents' and usage databases, the database viewer's SQLite handles): no process and no disk of their own; each ends with its request, stream or connection (SQLite handles also after 10 minutes idle) and is bounded in its feature; worker threads end with the node.
- **Unix sockets of the node** (`vault.sock`, `env.sock`, `bridge.sock`, `collab.sock`, `open.sock`, 0600): served by the instance's newest node and removed on exit only while still its own; one bound under a temporary name and left behind goes after 10 minutes, at a node's housekeeping.

On the hub's host:

- **ssh ControlMasters** (Linux and macOS, one per machine): end after 10 minutes unused or a minute without answers.
- **The desktop app's hub**: ends when the app closes its stdin (quit, crash), killed after 20 s.
- **Port forwards**: listeners on the hub host's loopback, nothing on the machine; `auto` forwards end after `browser.forwardIdle`, `manual` ones when stopped (kept in the hub database, or in remote mode in the desktop app's `remote-forwards.json`, and made again at start); all end when their machine is removed, the plugin is turned off or the hub stops.
- **Remote access** ([46](features/46-remote-mode.md)): `client.sock` while the hub runs (the desktop app's while `remote.ssh` is on), the WSS listener while published, the Cloud's signaling connection while published to a Cloud, the WebRTC helper `veldr-rtc` from the first offer until 60 s after its last session. Sessions end on revocation, user disablement, a dropped transport or the hub's exit.
- **Local AI workers** (`veldr-llama-worker`, `veldr-speech-worker`, never on machines): started on first use; exit after 5 minutes idle, when their model or runtime is removed, or with the hub.
- **AI subscription runs** (`claude`, `codex app-server` and ACP agents for the AI assistant): each in its own process group in a fresh 0700 scratch directory under `<run>/ai-oneshot/`; ends with its reply, an abort, its timeout or the hub (an ACP agent may stay warm a minute for the next task). The directory is removed with the run, a stale one after an hour when the hub starts.
- **Database viewer sessions**: closed after `databases.sessionIdle`, when their connection changes or is deleted, when the plugin is turned off, or with the hub.
- **The desktop app's views** (VS Code and browser tabs): hidden ones freeze after 2 minutes and unload after 15 unless they play audio, have DevTools open or download; closed ones go at once. The macOS Secure Enclave helper runs once per question, killed after 2 minutes.
- **In the hub's memory** (pairing codes, collaboration waits and approvals, agent collaboration's openings and activity, phone notifications waiting for the Cloud's relay): each bounded and timed out, gone when the hub stops; a notification that failed is not retried ([53](features/53-mobile-pwa.md#notifications)).
- **Dependency update check**: daily, only while `deps.channel` is not `pinned` and `deps.autoCheck` is on.

### On disk

On machines (the node's housekeeping runs at its start and daily):

- **Machine builds** (`~/.veldr/agent/<build>/`): put in place only with the expected SHA-256; removed unused for 14 days (a running node touches its own); an interrupted install's files after an hour.
- **A host's directory** (`<data>/hosts/<host>/`): touched by each node; another host's loses all but its executables after 30 days unused and goes whole after 180. Its executables (`pty-holder`, the QUIC helper, `hc/herdr-core`) are replaced by the next build's; running programs keep the file they started from.
- **The terminal core's database** (`<data>/termcore-<host id>.db`): finished terminals' records go a day after they finished; another host's database after 180 days unused, since its `pty-holder`s may run on without a node. herdr-core's state (`~/.local/state/herdr-core/`) stays until the user removes it.
- **code-server** (`~/.veldr/code-server/`): versions unused for 14 days; logs after 7 days; an interrupted install after a day.
- **Agent SDK** (`<data>/claude-agent-sdk/<version>/`): unused for 14 days.
- **Program windows' files** (Xvfb packages in the host directory, `~/.veldr/video/`, `~/.veldr/gpupick/`, `<data>/gui/`): unused for 14 days. Display and code-server logs are replaced at each start and cut at 1 MiB.
- **Uploads**: a temporary file beside its target goes when the upload ends, and one a node that ended left (noted in `<data>/hosts/<host>/pending/`) at the next node's housekeeping; the fallback `<data>/staging/` and pasted files in `<data>/uploads/` after 7 days. Dropped files and the Trash are the user's.
- **Commands** (`<data>/bin/`): rewritten at each node's start; the user's shell startup files are never written.
- **Machine database** (`<data>/machine-<host>.db`): terminal history within the `history.*` settings, removed with its terminal or when capture is turned off ([36](features/36-terminal-history.md)); AI usage cost records after 90 days.
- **Chat journal** (`<data>/chat-<host>.db`): within the `chat.max*` settings; closed chats after `chat.retentionDays`, a deleted chat at once. The agents' own session files are never touched.
- **Records of chat agents** (`<run>/chat-agents/`): go with their process group; an unreadable one after a day.
- **Managed agent configuration** (`<data>/collab-config/`): the last 3 activated versions; staging leftovers after an hour.
- **Credentials of the AI usage plugin**: the DeepSeek key (`<data>/usage/deepseek.key`) until removed in the panel; Kimi Code's files are Kimi Code's, which the plugin renews.
- **Other hosts' databases and chat host logs** on a shared home: after 30 days unopened ([40](features/40-shared-homes.md)).

On the hub's host:

- **Caches** (`~/.veldr/cache/` with the machines' builds and the Agent SDK, `<data>/artifacts/`): unused for 14 days.
- **Hub database** (`hub-<host>.db`): the vault's access log keeps the last 1000 releases and 500 other records; the AI review cache 30 days and 1 GiB; dictation habits 20 per user and 30 days; Git's reviewed hunks 20 000 per user and repository and 200 000 in all (the oldest go first), until unmarked or their machine is removed; agent collaboration's messages and ended sessions 7 days; pending pair requests 24 hours; each user's hidden agent sessions 500 per user (the oldest are listed again), until shown again or their machine is removed; the managed config's list of versions until an administrator removes one (its commit stays in the repository); users, grants, paired devices, whiteboards and providers' model lists until removed or replaced.
- **Local AI models and runtime** (`veldr/models/`, `veldr/ai-runtime/` in the user cache directory): until removed in the settings; never on machines.
- **Audit logs**: the desktop app's `audit.log` rotated at 5 MiB with one earlier file; `--audit-log` grows until you rotate it.
- **Identity and credentials** (`hub-identity.json`; `hub-wss.json`, certified again with the same key before it expires; `hub-cloud.json`, removed on sign-out or when the Cloud URL changes): until removed.
- **The desktop app's profile**: the favicon and Web App icon caches and the download records are bounded, the oldest dropped first; remote forwards go when stopped or with their hub; a deleted browser profile's or removed hub's storage goes at once or at the next start.
- **The Cloud** (Cloudflare): a cron every 15 minutes prunes expired sessions, device codes, pairing sessions, leases, signaling tickets, push deliveries and rate-limit windows.
