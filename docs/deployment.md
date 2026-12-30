# Deployment

veldr runs on one host (your laptop inside the desktop app, or an always-on Linux/macOS host as a headless hub) and reaches its machines over ssh; nothing listens on TCP on the machines, and nothing on a hub until you publish it.

- [Headless hub (CLI)](#headless-hub-cli)
- [Desktop app](#desktop-app)
- [Remote mode (hublink)](#remote-mode-hublink)
- [Self-hosting Cloud & Mobile PWA on Cloudflare](#self-hosting-cloud--mobile-pwa-on-cloudflare)
- [Air-gapped networks](#air-gapped-networks)
- [Running as a service](#running-as-a-service)
- [Upgrading](#upgrading)
- [Several hubs and development builds](#several-hubs-and-development-builds)
- [Files](#files)
- [Switching an idle legacy terminal service](#switching-an-idle-legacy-terminal-service)
- [Remote resources](#remote-resources)

## Headless hub (CLI)

```bash
curl -fsSL https://veldr.app/cli/install.sh | sh   # into ~/.local/bin; `sh -s -- --version vX.Y.Z --bin-dir DIR` to choose
veldr                                              # the hub (`veldr serve`)
```

The installer checks the archive and the executable against the release's `SHA256SUMS` and installs it. It is the only file: the helpers it needs are inside. The hub downloads its optional local AI runtime itself when asked to in its settings. To build from source, run `scripts/build.sh` and start `dist/packages/veldr-$(scripts/platform.sh)/veldr`.

Releases are for Linux (amd64 and arm64, each for glibc and for musl) and macOS (amd64 and arm64). On Windows the hub runs only inside the [desktop app](#desktop-app). The executable is its own platform's machine build too; machines of other platforms get theirs from the release ([air-gapped networks](#air-gapped-networks)).

Nothing is installed on machines beforehand: add them with **Add Machine…**, or for one run with `--ssh`. The hub runs OpenSSH with your `~/.ssh/config` in BatchMode. A machine that needs a password, a key's passphrase, a one-time code or a host-key confirmation shows **Sign in…**, which asks for it and leaves the login in an ssh ControlMaster that later connections reuse; this needs OpenSSH 8.4 or later on the hub's host, and ControlMaster support, which Windows' OpenSSH lacks ([Windows](#windows)). **Remember this password** keeps the secret in the [variable vault](features/30-variable-vault.md), which signs in with it while the vault is unlocked.

## Desktop app

The desktop app is the web UI in an Electron window with a hub of its own ([16](features/16-desktop-packaging.md)): a DMG or zip for macOS (Apple Silicon and Intel), a setup for Windows (x64), a deb or AppImage for Linux (x64 and arm64). Before the first launch check the file against the release's `SHA256SUMS` (`shasum -a 256 -c SHA256SUMS --ignore-missing`; on Windows `Get-FileHash`) and, for a public repository, its provenance (`gh attestation verify <file> --repo <owner>/<repo>`). It looks for a newer version when it starts ([upgrading](#upgrading)).

The app's hub listens on nothing until you publish it ([remote mode](#remote-mode-hublink)). Its instance is `desktop` in the default namespace ([39](features/39-nodes.md)): it keeps its settings, machines, vault and database in `~/.veldr/`, as `veldr` run without `--instance` does, so only one of the two runs on a computer at a time, and on every machine it shares the terminals and chats of that namespace's hubs. Quitting the app stops its hub; the machines' terminals keep running. Program windows are those of remote Linux machines.

To build the installers yourself, run `make desktop-dist` on the system they are for ([CONTRIBUTING.md](../CONTRIBUTING.md); signing and notarization: [RELEASING.md](../RELEASING.md)). Where it keeps its files: [files](#files); development copies: [several hubs and development builds](#several-hubs-and-development-builds).

### macOS

Drag the app into Applications. A release without a Developer ID signature is signed ad hoc, and Gatekeeper refuses its first launch: allow it once with Control-click → **Open** (macOS 14 and earlier), **Open Anyway** under System Settings → Privacy & Security (macOS 15 and later), or `xattr -dr com.apple.quarantine /Applications/veldr.app`.

**Full Disk Access.** macOS keeps programs out of other apps' data and asks before they open Desktop, Documents, Downloads or external disks. Grant it to the app (file browser, transfers, VS Code) and to the program the terminals run under, which macOS holds responsible for them: `~/.veldr/hosts/<host>/pty-holder`, or `hc/herdr-core` beside it where herdr-core is the terminal core. **Settings › Terminal › Permissions** shows both and opens System Settings. A grant applies to processes started afterwards (reopen the app, restart the terminal service, open new terminals) and is tied to the program's signature: an ad hoc signed app after each update, and the `pty-holder` after a release that changes it, need it again.

Started from Finder or a desktop launcher, the app runs no shell startup files: its hub's `PATH` is the launcher's plus `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and the system's directories (on Linux too).

### Windows

The app needs Windows' OpenSSH Client (installed by default on Windows 10 1809 and later and on Windows 11). The setup is unsigned: at SmartScreen choose **More info** → **Run anyway**. It installs per user, without administrator rights.

The hub there has no local machine and reaches SSH machines only (a WSL distribution running an ssh server can be added as one). Windows' ssh has no ControlMaster, hence no **Sign in…**: before adding a machine, accept its host key into the hub's own known hosts (the hub's ssh does not read yours) and put a key with a passphrase into the ssh agent, then **Retry** the machine.

```powershell
Push-Location "$env:USERPROFILE\.veldr"; ssh -F ssh_config user@host; Pop-Location   # once: accept the host key, then exit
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

## Installing plugins

In **Settings › Plugins**, choose **Install from ZIP** for a single file or **Local sources** to browse packages. On a paired desktop select **Workspace Hub** or **This device** first. You can manage a headless hub remotely. A hub published by another desktop accepts package changes on that desktop. Open **Details** to update or uninstall a plugin, check its version and processes, or see which Nodes have confirmed it. **Node sync** also shows removals while a Node catches up.

The built-in source contains the ZIPs supplied with the app. Add any number of directories on the selected host. Drop a local folder or enter its absolute path. Rescan after copying ZIPs into a folder. Only files directly in the folder are considered. Removing a source preserves installed plugins and leaves the directory untouched.

The installer lists any missing dependencies it can supply. Check the versions, sources and signing keys before accepting all of them. If a required release is unavailable, add a source or install it first. Update incompatible installed versions separately. Turn off the plugins that use a provider before disabling it. Uninstall them first to remove it.

Plugins have the access of the account running them. On first install compare the public key fingerprint with one obtained independently from the publisher. A valid signature alone cannot establish the publisher’s identity. Updates must keep the same key. An unexpected key change or a broken signature warrants a new copy from the publisher. To deliberately change publishers, verify the new source before uninstalling and reinstalling. Saved plugin data remains accessible to the replacement.

For an unsigned ZIP, review its source and compare its SHA-256 with a trusted copy. The desktop asks for a second confirmation. The CLI prints a warning and requires `--allow-unsigned SHA256`. For a group install, review the list and repeat the command with the printed `--approve` value and, if prompted, the matching `--allow-unsigned` value. Use `veldr plugin inspect FILE.zip` to check its digest and signature before installing or updating.

Run `veldr plugin install FILE.zip` once on the hub. You can also install offline while it is stopped. Omit `--instance` for the normal desktop. For a named namespace, use the same `--instance NAME` as the node, including a headless hub’s `--node-instance` override. Use `--instance dev` for development.

Connected nodes automatically receive the machine modules of enabled plugins. Disconnected nodes catch up when they reconnect. The first action waits for that node to confirm the selected version. You do not need to copy ZIPs to SSH machines or install anything on them.

A separate desktop connecting to a remote hub controls its own workbench. For a package with both workspace and client entries, approve the same ZIP on that desktop too. The digest must match. A client-only package belongs on the desktop. The desktop’s built-in hub handles its local packages.

Use `veldr plugin list` to check active and pending versions. Install a higher version with `veldr plugin update FILE.zip` and remove a package with `veldr plugin uninstall ID`. Check pending changes before choosing **Restart Plugins** or running `veldr plugin restart`. The old version stays in service until the restart. If a command loses its reply, check the list before repeating it.

You can replace or uninstall a plugin that ships as a ZIP. Your choice survives an application upgrade. To restore a removed default, open **Local sources** and choose **Install** under **Included with the app**, or run `veldr plugin install ID --source builtin`. Uninstall any replacement first.

## Remote mode (hublink)

A hub opens no TCP port by default. Publish it from **Settings › Remote Access** on either a desktop or a headless hub. Pair only devices you trust with a shell on every machine. See [device access](features/08-web-access-and-security.md) and [remote mode](features/46-remote-mode.md).

- **SSH** works on Linux and macOS. A headless hub listens on the private `<run>/client.sock`. The desktop hub opens this socket when `remote.ssh` is enabled. The local owner can run `veldr pair` or `veldr devices` to pair, list or revoke devices. To restrict an SSH key to the relay command, use the line shown under **Settings › Remote Access**.

  ```text
  command="veldr dial --instance X",restrict ssh-ed25519 AAAA...
  ```

  This limits the SSH command only. Approving a pairing still gives the device full control through the hub.

- **WSS** (devices without SSH, such as the Mobile PWA). `remote.wss.listen` or `veldr serve --wss-listen <host:port>` serves `/hublink` over TLS. A phone's browser accepts only a certificate its system trusts: give one with `remote.wss.cert` and `remote.wss.key` (`--wss-cert`, `--wss-key`); the hub watches the files and restarts the endpoint with a renewed certificate (WSS sessions reconnect once). Without one the hub serves its own self-signed certificate, which desktop apps pin and browsers refuse. Name the interface (`127.0.0.1:8443` behind a reverse tunnel or VPN, `0.0.0.0:8443` for the LAN) and open only that port; on macOS and Windows the system firewall asks once. A flag fixes the setting (`--wss-listen=` keeps the endpoint off).

  ```bash
  veldr serve --wss-listen 0.0.0.0:8443 --wss-cert /etc/veldr/hub.crt --wss-key /etc/veldr/hub.key
  ```

  On a tailnet, `tailscale cert hub.tail1234.ts.net` writes a certificate and key browsers trust for the host's name: give them to the hub, listen on the Tailscale address or every interface, and put `hub.tail1234.ts.net` in `remote.wss.advertise` so that pairing offers name it. Renew it by running `tailscale cert` again from a timer.

- **Cloud** lets desktop apps and phones find a hub without an inbound port or SSH. Use the same [self-hosted service](#self-hosting-cloud--mobile-pwa-on-cloudflare) and account on both ends. Set up TURN when the two networks cannot connect directly.

### Pair a headless hub through Cloud

With `veldr serve` running, use a trusted console on the server. Run the commands as the hub owner. Add `--instance NAME` to each for a named instance.

```bash
veldr cloud login --url https://cloud.example.com
veldr cloud publish
veldr cloud status
veldr pair --cloud
```

1. Approve the login code in a browser on any trusted device. The server needs no browser or display. Check that the hub is published and connected.
2. In the desktop hub switcher, choose **+ › Cloud**, enter the same service address and sign in with the desktop’s own device code. In the Mobile PWA, tap **Choose a Cloud Hub** and sign in. If you already have pairings, open **Hubs and pairing**. Select the server from the directory while the console waits.
3. Compare **both** the hub and device fingerprints on the console and the client. Confirm on both. If either differs, cancel. Each paired device has full access.

When upgrading a self-hosted installation, [apply the D1 migrations](#self-hosting-cloud--mobile-pwa-on-cloudflare) before updating the clients. Sign the publisher in once to replace an older account session with a hub registration. Existing Noise keys stay paired. For older Cloud entries that cannot confirm removal, check and revoke the matching device on the hub.

After deployment, the hub can restart without an interactive login. A replacement device needs a new pairing window. An already paired desktop can open one under **Settings › Remote Access › Pair a Device**. Direct pairing codes and the phone’s QR shortcut remain available.

To publish a desktop’s built-in hub, select the same Cloud account in **Remote Access**, register the hub and enable publication. Signing in to access remote hubs alone leaves this computer unpublished. A Cloud entry tries trusted WSS before WebRTC. A separate direct entry keeps its own device key.

Use `veldr cloud unpublish` to stop publishing or `veldr cloud logout` to remove the registration. Revoke a lost server’s registration in the Cloud portal under **Hubs**. Revoke lost clients in the hub’s device list. If a client cannot confirm remote removal, retry or verify the device list before forgetting it locally. Other routes to the same hub stay paired.

`veldr serve --audit-log FILE` records security-relevant events as JSON lines and never rotates the file: rotate it with the system's tools (the hub appends by path, so moving the file away starts a new one). The desktop app's hub keeps its own `~/.veldr/audit.log`, rotated at 5 MiB.

## Self-hosting Cloud & Mobile PWA on Cloudflare

The Cloud (`cloud/`, a Cloudflare Worker with a D1 database and a Durable Object per hub) signs users in, helps desktop and mobile clients establish WebRTC connections across NATs and relays encrypted phone notifications. The Mobile PWA (`mobile/`) is static files. Configure the service address on each client and publisher. The committed Wrangler configurations are templates (`scripts/check.sh` keeps them free of account IDs and domains): your deployment's settings go to the git-ignored `cloud/wrangler.local.toml`, `mobile/wrangler.local.toml` and `mobile/public/config.json`, which the `make` targets below write from the environment, and the secrets to `wrangler secret put`. Every variable and secret is described in [cloud/README.md](../cloud/README.md); other static hosts for the PWA in [mobile/README.md](../mobile/README.md).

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
5. **Set up TURN** for desktop and mobile clients behind restrictive NATs and firewalls. If direct ICE checks fail, both peers need access to the relay. Use Cloudflare Realtime TURN or your own coturn ([NAT traversal](../cloud/README.md#nat-traversal)); running hubs pick it up without a redeploy.
6. **Deploy the PWA.** `make mobile-cf-config` writes `mobile/wrangler.local.toml` and `mobile/public/config.json` (`WORKER_NAME` renames the Worker, `WORKERS_DEV=1` keeps its `*.workers.dev` address beside the custom domain); `make mobile-deploy` builds the PWA and deploys it as static assets. Check that `config.json` names the Cloud and that the page's `Permissions-Policy` allows `camera=(self)`, which the QR scanner needs. Without `CLOUD_URL` the configuration is `{}`: the PWA has no Cloud sign-in and pairs only with hubs over a browser-trusted WSS endpoint, without lock-screen notifications.

   ```bash
   MOBILE_DOMAIN=mobile.example.com CLOUD_URL=https://cloud.example.com make mobile-cf-config
   make mobile-deploy
   curl -fsS https://mobile.example.com/config.json
   curl -fsSI https://mobile.example.com/ | grep -i '^permissions-policy:'
   ```

7. **Connect a hub.** Follow [Cloud pairing](#pair-a-headless-hub-through-cloud).
8. **Pair a phone.** Open `https://mobile.example.com` and sign in. Select a published hub or scan its **Cloud QR** code. Compare fingerprints before approving. On iOS and iPadOS 16.4 and later, add the app to the Home Screen and open it from there for [notifications](features/53-mobile-pwa.md#notifications). Enable them per hub.

**Updating Cloud and the PWA.** Upgrade the clients, hub and service together. Apply D1 migrations, including `0003_hub_registrations.sql`, then run `make cloud-deploy` and `make mobile-deploy`. Update the Service Worker and reload older tabs or reopen the Home Screen app. Sign in again to register publishers that used account sessions. Existing Noise pairings stay on the hub. For live logs run `cd cloud && pnpm exec wrangler tail --config wrangler.local.toml`.

Opening the updated PWA upgrades the local database to IndexedDB version 4. Older clients that replace entire review lists cannot reopen it. Keep the new storage reader during rollback. Clearing site data deletes the phone's pairing keys and unresolved actions.

The phone keeps [unresolved actions](features/53-mobile-pwa.md#unknown-outcomes) until you dismiss them or remove the pairing. Retry expires seven days after disconnection. The next session read, write or database upgrade strips expired details, including destinations and previews. A suspended browser cannot erase them at the deadline. An interrupted retry leaves a marker that cannot resend. Check the result on the hub before trying again. Terminal input and its preview stay off disk. Check the terminal before retyping.

### Testing on real phones

Mobile browsers allow WebCrypto, Service Workers, Web Push and the camera only in a secure context, so phones need HTTPS even against a development Cloud. `make dev-cloud` runs a local Cloud on `:8787` (or `make dev-cloud-worker` the real Worker, with `APP_SECRET` and `BOOTSTRAP_SECRET` in `cloud/.dev.vars`) and `make dev-mobile` the PWA on `:5175`; point a hub at it with `remote.cloud.url = http://127.0.0.1:8787`, and reach it from a phone through Tailscale Serve (`tailscale serve https / http://127.0.0.1:8787`), a Cloudflare Tunnel (`cloudflared tunnel --url http://127.0.0.1:8787`), or a Worker preview with a D1 database of its own (`CF_PREVIEW_D1_ID` when running `make cloud-cf-config`, then `make cloud-preview`).

## Air-gapped networks

Machines need no internet access ([09](features/09-air-gapped-installs.md)):

- **Machine builds.** With `--offline`, the hub supplies verified local builds over SSH and never requests release files directly, over an SSH tunnel or through a machine download. For a different platform put the matching release’s `SHA256SUMS` and archive in `--agent-dir`. The setting `machines.download` cannot override offline mode.
- **Connected installations.** A machine that lacks its build downloads its platform's archive from the hub's release itself (curl or wget; `machines.download` or `--machine-download=false` turns this off), else the hub uploads it over ssh from `--agent-dir`, its cache, its own executable (a machine of its platform) or its own download. Either way it is checked against the release's `SHA256SUMS`, which the hub fetches over its own HTTPS (through `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) or, when it cannot reach the release, through the machine over `ssh -W`, which the machine's sshd must allow (`AllowTcpForwarding`).
- **code-server and its extensions** are resolved on the hub's host and uploaded (`codeServer.install`, or `--code-server-install`, lets machines download them or use an installed code-server instead, falling back to the upload; a change applies when code-server next starts).
- **Claude Code's chats** need Anthropic's Agent SDK, which no executable carries. For chats that supply MCP servers, use Claude Code 2.1.326 or newer so the SDK can pass server credentials over standard input. A machine may download the pinned version from the npm registry when online. Otherwise the hub uploads a verified copy.
- AI usage normally reads subscription limits from the machines and public provider status from the hub. Running the hub with `--offline` stops both, including manual refreshes. The panel marks previously saved limits as stale and keeps token counts visible. Offline costs are unknown.

If the Dependencies panel reports invalid manual pins, restore a complete `deps-overrides.json` from a trusted backup, including previous versions. Until the file is readable again, the Hub ignores manual pins and pauses changes to them and expiration of their cached files. Use the panel to remove individual pins. If someone else changes a pin while a dialog is open, refresh the panel before trying again.

Back up `artifacts/manifest-cache.json` with the Hub state. After upgrading a Hub that used a signed dependency channel, check for updates once to replace a legacy cache that lacks a signature. Until then, compiled versions and manual overrides apply. If the Dependencies panel reports an unreadable or incompatible cache, restore the latest trusted copy from this Hub or use a release that understands its format. Deleting it loses the recorded sequence that prevents downgrades.

For public metadata and managed outbound requests, `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and `NO_PROXY` (supporting IPv4/IPv6 CIDR ranges and bracketed IPv6 host:port entries such as `[2606:4700:4700::1111]:8443`) apply uniformly, with loopback addresses always excluded from proxying and Cloud signaling WebSockets traversing HTTP `CONNECT` proxies. Corporate root CAs are honored via `NODE_EXTRA_CA_CERTS`; environments requiring NTLM/Kerberos proxy authentication or PAC scripts should route the hub/node through a local authenticating proxy bridge.

If an online model or runtime download times out, restart the installation to resume from a retained partial file. A resumed download undergoes the same digest check as a fresh download. You can also supply the file through a seed directory.

A hub that reaches the internet thus serves machines that do not. When the hub's host is offline too, prepare a bundle on a connected computer:

```bash
veldr fetch-assets ./bundle                          # code-server and extensions, all platforms
veldr fetch-assets --platforms linux-amd64 ./bundle  # only what you need
curl -fsSL -o ./bundle/claude-agent-sdk-0.3.353.tgz \
  https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-0.3.353.tgz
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

**Review the paired device list before upgrading.** Revoke every device that should no longer have full control, including phones, former viewers and devices associated with disabled accounts. The upgrade retains every pairing still on the list and ignores older grants and user restrictions. Revoked keys stay revoked.

Upgrade the hub, desktop clients and Mobile PWA together for Hub API 6. Reload open browser tabs after updating. Devices that remain paired keep their keys and identity. Save work in VS Code’s integrated terminals before restarting a hub because the [editor server can stop](#remote-resources).

New terminals on the built-in service keep their screen and input modes with the PTY. An existing holder continues running the binary that started it. Use a new terminal to get checkpoint recovery immediately. Stopping the terminal service ends running programs.

Before changing terminal services, open **Settings › Machines**, select a machine and choose **Check occupancy**. The [read-only inventory](reference.md) includes hidden chat hosts even when idle. Repeat the check after programs finish. Resolve unknown observations and let active programs finish. An empty observation alone does not ensure another hub has stopped opening terminals. An explicit stop still ends programs.

AI usage history keeps earlier estimates through upgrades. An unknown cost can mean missing token counts, an unrecognized API endpoint or an older aggregate. Reconnect machines to fill missing estimates when rates become available. Disabling a machine retains its cached reports. Removing it discards those reports and cancels pending scans.

The desktop app tells of a newer version when it starts and in **Check for Updates…** (from the first release that has it; before that, install the newer app over the old one). It downloads the installer after you agree, checks it against `SHA256SUMS`, then quits and opens it. **Settings › Notifications** turns the look at startup off. For a headless hub run `veldr update` (from the first release that has it; before that, run the installer again), then restart the hub, or let `veldr update --restart` restart the service that runs it. `veldr update --check` changes nothing. Machines take the new build at their next connection: its node takes over from the older one, whose terminals keep running ([39](features/39-nodes.md)); builds unused for 14 days are removed. A busy chat host stays in service. After a request to upgrade an older host, the node retries once all chats settle. Agents resume their sessions on the next message. If the host does not change, check its status and use **Restart Chat Host** in the Chats panel when idle.

Upgrade paired hubs before deploying desktops that require checked saves. When the desktop reports `hub_outdated`, keep a separate copy of unsaved edits before restarting or closing the window. Update the remote hub and reconnect. If a save instead reports `outdated`, reconnect the machine to pick up the node that can verify the request.

What the newer hub keeps changes on its first start, so an upgrade cannot be undone by installing the older build again:

- Databases are migrated forward, never back. An older build opens a newer one read-only: an older chat host refuses to serve a newer chat journal, so the machine's chats stay unavailable until its `chat-<host>.db` is moved away.
- Whiteboard moves existing scenes, versions and workspace links into its private database on first use. Back up the stopped hub before upgrading. Older builds cannot open boards from the new location.
- The hub's own `known_hosts` is filled once, at its first start, from the lines `~/.ssh/known_hosts` and the system's file hold for the stored machines and their jump hosts (as `ssh -G` resolves them). Start the hub with `ssh` installed and without `--machine`, or each machine left out asks for its key again. From then on the hub's ssh asks before trusting a new or changed key, whatever `StrictHostKeyChecking` in `~/.ssh/config` says, and keys a system's `ssh_known_hosts` rotates later are not picked up.
- Settings that no longer exist are listed under Settings › Problems and ignored; their values are not carried to the settings that replaced them unless migrated on startup.

## Several hubs and development builds

Hubs of one namespace (`--node-instance`, by default `--instance`) on different hosts share the machines' nodes, terminals and chats, as tmux clients share a server ([39](features/39-nodes.md)); each keeps its own settings, keybindings, machines, vault and database on its own host. Hubs of different namespaces share only the machines' builds. A namespace has one hub on a host ([architecture](architecture.md#product-model)): the desktop app and `veldr` without `--instance` both use `~/.veldr/`, so while one runs the other does not start. Give a hub that must stay apart its own `--instance` (state in `~/.veldr-<instance>`).

Development runs use instance `dev` (`make dev-desktop`, `make dev-hub`, [AGENTS.md](../AGENTS.md)). A packaged copy runs isolated beside the installed app with `VELDR_DESKTOP_DEV` (`1` for `dev`, or a name other than `desktop`) and its own `--user-data-dir`; on macOS start its executable (`veldr.app/Contents/MacOS/veldr`), since `open` activates the running copy. Stop a named instance's terminal core (**Stop Terminal Service (Ends All Terminals)…** in the machine's menu) before removing its `~/.veldr-<name>/`.

## Files

Each computer keeps veldr's state in its user's home; [reference](reference.md#files-and-directories) lists every file.

**The hub's host.** The data directory `~/.veldr[-<instance>]/` (on Windows `%USERPROFILE%\.veldr[-<instance>]\`) holds what to back up:

- `settings.json`, `keybindings.json`, `machines.json`, `web-apps.json`;
- `vault.json`, encrypted under its passphrase;
- the hub database `hub-<host>.db` for paired devices and agent collaboration. Copy it while the hub is stopped.
- `hosts/<host>/plugins.db` for trusted installations and `plugins/<host>/<id>/state.db` and `files/` for plugin state and saved files, including whiteboards. Copy these while the hub is stopped and restore executable code only from a trusted backup.
- `hub-identity.json`, the hub's key: without it every paired device must pair again;
- the AI providers' `ai-providers.json` and `ai-credentials.json`, the database viewer's `databases.json`, `databases-credentials.json` and the `databases.key` that seals them;
- `collab-config/` (the managed agent configuration's Git repository) and `deps-overrides.json`;
- `known_hosts`, the host keys the hub's ssh trusts (its own, apart from `~/.ssh/known_hosts`): keys are added when you confirm their fingerprints in a sign-in and removed in Settings › Machines; losing it means confirming each machine's key again.

Stop the hub before restoring a backup. Restore provider settings with their credentials and database connections with their sealed credentials and key from the same backup. An interrupted multi-file commit for `databases.json` + `databases-credentials.json` or `ai-providers.json` + `ai-credentials.json` leaves a `.databases.commit.json` or `.providers.commit.json` recovery journal. On the next start or reload, recovery rolls forward only targets that still match their recorded prior version; if any target was modified outside the hub, the commit stays blocked with the journal and staged files intact. Provider settings cannot be modified until a recovery conflict is resolved. To keep the current files on disk, stop the hub and delete the `.databases.commit.json` / `.providers.commit.json` journal and its `.databases*.json-*` / `.ai-*.json-*` staged files. A persistent 0600 `.commit.lock` file in each data directory serializes atomic file and multi-file commits via kernel-held SQLite locks, which the operating system releases immediately when the holding process exits or crashes (skip it when restoring backups). On shared homes mounted over NFS, do not mount with `nolock`: without NLM/NFSv4 locking, `fcntl` locks do not serialize across hosts.

`ai-credentials.json`, `databases.key`, `hub-identity.json`, `hub-wss.json` (the WSS endpoint's own certificate) and `hub-cloud.json` (the publisher registration) are secrets; keep their backups as such. `~/.veldr/cache/` and `veldr/` in the user cache directory (`~/Library/Caches`, `~/.cache`, `%LocalAppData%`: code-server downloads, local AI models and runtime) cost only downloads to lose.

A data directory can hold several hub databases of one computer made under different host names: the hub uses the one written last and logs the others, leaving them alone. To use another, stop the hub and its nodes (`veldr node stop`) and move the unwanted files out of the data directory ([40](features/40-shared-homes.md)).

**The desktop app.**

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| The app | `/Applications/veldr.app` | `%LOCALAPPDATA%\Programs\veldr-desktop\` | `/opt/veldr/` (deb), or the AppImage |
| Electron profile | `~/Library/Application Support/veldr-desktop/` | `%AppData%\veldr-desktop\` | `~/.config/veldr-desktop/` |

The Electron profile holds the paired hubs, this device's key, the vault's unlock key and the pages' storage. Removing it forgets the paired hubs (pair again) and the vault's unlock key (turn Touch ID or Windows Hello on again in the vault's settings). Uninstalling removes only the app.

**Machines.** In `~/.veldr[-<instance>]/` on each machine, the chat journal (`chat-<host>.db`), the terminal core's database (`termcore-<host id>.db`) and the machine database (`machine-<host>.db`: terminal history, AI usage cache) hold state; builds, code-server, helpers and logs are installed again when needed. To remove an instance from a machine, stop its terminal core first (**Stop Terminal Service (Ends All Terminals)…**, or `veldr node stop --terminal-core --instance <name>` there), then delete its directory. herdr-core keeps its own state in `~/.local/state/herdr-core/` until you remove it. On a home several hosts share, each host's files carry its host id, and another host's go after the retention below ([40](features/40-shared-homes.md)).

## Switching an idle legacy terminal service

A running herdr-core remains available after an upgrade. To switch it to the built-in service, finish its programs and chats, disconnect all hubs and direct clients, and wait for the chat host and every node to exit. Older nodes can continue serving connections after another node takes over. Keep all clients disconnected throughout the switch.

On the machine, use the packaged executable with the same herdr-core digest as the installed copy. Run `veldr node migrate-terminal-core --instance NAME` for the intended namespace. Omit the instance argument only for the default namespace. The command refuses a live terminal, including a hidden host. It stops the empty service only after importing and checking the layout. Reconnect with the updated build to start the built-in service.

If the command fails, check which service still answers before proceeding. If the original still runs, correct the reported problem and repeat the offline procedure. If it has exited, verify the imported layout with the updated build. Keep the machine's existing databases and legacy state. The separate `node stop --terminal-core` command ends programs even if importing the layout fails. See [RELEASING.md](../RELEASING.md#terminal-core-transition) for release sequencing and stop-cutover rules.

## Remote resources

The desktop Extension Host keeps device-local state and files under `plugins/` in the originating session’s storage partition. They last until that data is cleared. They stay on the device when the window connects to a remote workspace.

The hub keeps one approved ZIP and at most one pending change per ID. A committed update replaces the old archive. A committed removal drops it and the plugin’s `cache/`. The hub remembers removed IDs until explicitly reinstalled. It reuses the private built-in source cache, replacing changed ZIPs and dropping retired releases when the build changes. It stores user directory paths until the source is removed. It retains the IDs of stores with machine bindings so [machine removal](features/27-plugins.md#trusted-code-and-live-membership) still reaches them. Settings, keybindings, the plugin’s private database and `files/` survive reinstallation. Remove the plugin’s data directory manually only if you intend to erase that data permanently.

Each node keeps verified code and cache files under `hosts/<host>/node-plugins/<hub>/<id>/<version>/<digest>/`. An action starts a worker on first use. The worker ends on withdrawal, replacement, session loss or node shutdown. A stalled invocation has a deadline. Synchronization removes superseded builds after the last session using them releases them. Housekeeping removes directories of disconnected hubs after 30 days without synchronization.

Each hub owns its workspace Extension Host. The child uses inherited pipes and exits when the hub disconnects, the last hosted activation retires or plugins restart. A lost child can recover without restarting the hub. If the host fails repeatedly, fix the cause and use **Restart Plugins**. Desktop Main owns the local Extension Host until its last window connection closes. Both hosts discard their in-memory mirrors on exit.

Remove machines or change their SSH targets through the UI. The hub records each retired machine ID in the machines file’s `forgetting` list, including IDs supplied by `--ssh`. It keeps the record until every plugin has confirmed cleanup of its machine-specific data, even if the plugin is off. Audits and history keep their own retention rules. After a failure the hub retries a limited number of times, on startup and before reuse. The record never expires and blocks reuse while cleanup is pending.

Deleting a machine by hand leaves its plugin data in place. Reusing its ID by hand carries that identity and data to the new entry. If the hub cannot read the machines file, it skips cleanup and refuses removal or replacement. Repair the file and restart the hub, keeping every pending `forgetting` entry.

What veldr starts or writes, its owner, what ends it and how long its files stay (AGENTS.md rule 6; the reasoning is in [10](features/10-remote-resource-lifecycle.md)). Limits and defaults are the code's and [reference](reference.md)'s. `<data>` is `~/.veldr[-<instance>]` on the machine, `<host>` the host's key, `<run>` the namespace's runtime directory on the host ([files](reference.md#files-and-directories)).

[Layout inspection](reference.md#local-layout-inspection) uses the launching process’s pipes. Close its input to end sharing. A lost connection requires a new launch and approval. The hub stores no grant and starts no machine process for inspection. Pane activity uses existing state on the built-in desktop. Sharing ends without stopping terminals. The desktop drops previews and retains only operation outcomes in bounded diagnostics. The launcher controls retention of its copies.

The [Playground inspector](reference.md#synthetic-command-inspection) owns an ephemeral local browser. The launcher closes it after a single operation, on EOF, signal or expiry. Screenshots are returned in memory. The recipient controls retention.

### Processes and connections

**Restart Plugins** in **Settings › Plugins** briefly interrupts plugin connections for every device on the selected hub. The hub process, paired sessions and machine connections stay up. Ordinary terminal programs continue under their terminal core. If a plugin that switches immediately fails to start, turn it off and back on. For a failed restart, review the current switches before choosing **Retry Plugin Restart**. If the hub cannot confirm cleanup, including release of code-server, it can block reactivation until the process restarts. Quit and reopen the desktop app for its built-in hub, or restart the headless service on its host.

On machines:

- **Node** (`veldr node`, one per namespace and host): started by a hub when none answers; ends 15 s after its last client, on `veldr node stop`, once a newer build's node took over and its sessions moved (at most 10 minutes), or once its executable is removed. Private `<run>/node.lock` (exclusive lock of the active node) and `<run>/node.clients.lock` (shared lease held by each active or draining node; taken exclusively with `node.lock` and `termcore.lock` by `veldr node migrate-terminal-core`) are reused for the lifetime of the runtime directory; the OS releases each lock on process exit. Log `<data>/hosts/<host>/node.log`, 1 MiB and one old file.
- **A hub's connection** (one per hub and machine): ends with its ssh session or socket connection; keepalives end a dead one. With `machines.transport` `auto` or `quic` on a direct SSH host, QUIC helpers on both sides carry it: the machine's listens on one ephemeral UDP port only until the hub connects or a short deadline passes, both exit with the session, and any failure stays on ssh.
- **Terminal core** (`<run>/hc.sock`): the node's own, with one detached `pty-holder` per terminal, or herdr-core as a user service; it outlives node and hub and ends only when stopped (**Stop Terminal Service (Ends All Terminals)…**, `veldr node stop --terminal-core`) or with the machine. Private `<run>/termcore.lock` serializes built-in core startup, takeover and offline migration; the OS releases it on process exit and nodes reuse the file for the lifetime of `<run>`. A `pty-holder` ends with its program, when killed, when the core stops, or within 30 s once nobody is attached and its socket is gone (its run directory removed), since no node could reach it again. Each `pty-holder` pre-reserves a 64-byte `<run>/pty/<addr>.exitres` file at start so the exit record it commits on exit (`<run>/pty/<addr>.exit`) needs no new data block under `ENOSPC`; `<addr>.exit` goes once a node knows of it and every one when a node of the core starts, and orphan `*.exitres` files with no live holder (including any left by an earlier release) are removed when the next node starts; a `machine.exec`'s (`<run>/pty-exec/`) goes with the exec, or 10 minutes on when the node did not see it end.
- **Live terminal state** stays in memory. Session matching keeps short-lived screen fingerprints only on the observed machine and releases them with observation. The holder bounds scrollback and its replay ring. The node shares a bounded output suffix across viewers. Detaching a view releases its transfers, and ending the holder releases the authoritative state. Only opt-in [history capture](features/36-terminal-history.md) saves terminal output across programs.
- **Diagnostic log tails** (`Op.Logs`): read on demand from allowlisted machine logs (`node.log`, `chat-host.log`, feature logs) with a 64 KiB cap; no process or disk file is created.
- **Terminals**: owned by the layout; end when their pane, tab or workspace closes (after the undo time), when killed, when their program exits or when the core stops. They outlive pages, hub and node.
- **Manual chat host restart** requires an idle host. If confirmation fails, check the host’s status in chat settings before retrying. Update older nodes for verified restart. The separate stop action remains available.
- **Chat host** (`veldr chat-host`, a hidden terminal, one per instance and machine): started by a chat request, a page's subscription, or a page asking which agents a machine that became ready can start, when none serves; exits after 60 s with no agent and no connection, with the terminal core, or when a newer build asks it to make way while no chat works. After a busy refusal a node holds at most one deferred idle watch for the old host; it ends when the host disconnects, the node stops or the pending replacement is retired. A node holds `<run>/chat.transition.lock` during startup and replacement; the OS releases the lock on process exit and nodes reuse the file for the lifetime of `<run>`. Log `<data>/chat-host-<host>.log`, 1 MiB and one old file.
- **Chat agents** (`claude`, `codex app-server`, Pi, ACP agents; side chats are chats too): each in its own process group under the chat host; ended after `chat.idleStopMinutes` idle, beyond `chat.maxLive`, on close, archive, delete or handoff, and with the host. A killed host's groups are on record in `<run>/chat-agents/`: the next host, or the node's housekeeping, ends each one that is provably still that group and leaves anything else alone. The host's short runs (listing and importing sessions, model lists) are bounded in number and time.
- **Pi collaboration extension** — The host writes a versioned private module only for the life of the collaborating process. A new start uses a new file. The chat's retention policy removes leftovers after a crash.
- **Collaboration MCP servers** (`veldr collab-mcp`): children of a collaborating chat's agent, ending when it closes their stdin; stopping a workspace's collaboration stops the agents that agents started there ([47](features/47-agent-collab.md)).
- **Vault MCP servers** (`veldr mcp`): started by coding agents' CLIs, never by veldr; exit when their stdin closes. A `run_with_env` command runs in a process group of its own, killed at `vault.runTimeout`, on cancel or with the server.
- **code-server** starts on demand and belongs to the node. A hub releases it after `--code-server-idle` without a VS Code connection, on turning off VS Code, on **Restart Plugins** and on orderly hub shutdown. The node stops it unless another hub still has a VS Code socket open on that same node. Stopping it ends the processes in its integrated terminals. The next use starts it again. **Stop VS Code** explicitly stops the server and is available only while the plugin is enabled. The owning node stops its server on exit. The server also exits after an hour without connections.
- **Program windows** (remote Linux machines with the GUI on): Xvfb or Xwayland in its own session, exiting a minute after its last client; the GUI helper's window manager, a child of the node that exits when its last hub leaves; the display keeper, holding the display while the terminal core runs; one video encoder per window sent as video, kept a minute after its stream ends; one System V shared memory segment (0600), marked for removal once attached.
- **Downloads by the machine** (its build, code-server or the Agent SDK with curl or wget; `apt-get download xvfb`): bounded in time and size; a partial file is removed.
- **Project statistics** runs on demand on the selected machine. Cancelling, changing the target or ending the request stops new reads. A slow system call still holds its scan slot until it returns. The diagnostic preview can include the count of pending calls at response time. No source copies, cache or scan history are written.

- **Model prices.** The hub fetches the public [LiteLLM table](features/57-model-pricing.md) on startup and daily by default. Allow HTTPS to `raw.githubusercontent.com`. A failed refresh preserves the last usable snapshot in the hub database. In **Settings › Model Pricing**, refresh manually or enter prices per million tokens by model ID. The first successful estimate uses current rates even for old logs. Subsequent edits leave saved amounts intact. Offline mode and a new installation without a successful download show unknown costs. Disabling `plugins.pricing.enabled` stops downloads, new estimates and table-derived context limits while preserving recorded charges. Each live machine connection caches at most two tables. The hub keeps unpriced AI Assistant request counts and token details for up to 90 days before dropping the details and retaining daily totals.
- **Public metadata.** Use HTTPS_PROXY or HTTP_PROXY to tunnel requests and NO_PROXY for exclusions on the original hostname. Proxies must permit CONNECT to a numeric destination. Signed manifests, LiteLLM prices, public status feeds and explicitly requested bibliography records use this transport. Bibliography responses stay in the editor until applied or dismissed. The hub keeps no on-disk bibliography cache. Run the hub with `--offline` to prevent online lookups.
- **LaTeX Studio** needs no installation for formula previews. For confirmed PDF builds use system TeX Live with pdfLaTeX and a working sandbox on the selected machine. On macOS use the standard MacTeX installation and sandbox-exec. On Linux use /usr/bin/pdftex and Bubblewrap with namespace creation and size-limited tmpfs available. A host policy denying namespace creation leaves compilation unavailable. Checking PATH does not grant trust. One short-lived build at a time owns its process group and private staging directory. Cancellation, timeout, disconnection or loss of access ends the request. The node removes each verified build directory at completion. When the machine worker starts and during housekeeping it also reclaims verified, unlocked jobs older than an hour in that release’s cache. Unmarked, substituted and legacy directories require manual inspection. Saved figures share the same staging and cleanup lifetime as source snapshots. The panel releases its source and figure watches and in-memory preview when closed.

- **Commands of features**: `git` (one per request in its own process group, killed at its timeout or when the request ends; `gc.autoDetach=false`, so nothing runs on in the background), `rg` for Project Search (killed after 30 s, at its match limit or when the request ends), the AI usage plugin's `security`, `ps` and `lsof`, `agy usage --json` only with `usage.antigravityCli` and once per account across machines (killed after 20 s), `grok agent stdio` only for an ended Grok sign-in on a manual refresh or a visible panel (its process group killed after 15 s or once answered); the usage plugin's programs each run in a private temporary directory removed when they end (one a crash left goes with the system's temporary files), the macOS Full Disk Access check (one short `/bin/sh` through the terminal core), **Reveal in Finder**. Each is bounded per machine.
- **Streams, watches and threads in the node** (terminal streams, agent detection and session finders, file and Git watches, folder reads and walks, terminal history captures, port probes, the readers of agents' and usage databases, the database viewer's SQLite handles): no process and no disk of their own; each ends with its request, stream or connection (SQLite handles also after 10 minutes idle) and is bounded in its feature; worker threads end with the node.
- **Unix sockets of the node** (`vault.sock`, `env.sock`, `bridge.sock`, `collab.sock`, `open.sock`, 0600): served by the instance's newest node and removed on exit only while still its own; one bound under a temporary name and left behind goes after 10 minutes, at a node's housekeeping.

On the hub's host:

- **ssh ControlMasters** (Linux and macOS, one per machine): end after 10 minutes unused or a minute without answers.
- **The desktop app's hub**: ends when the app closes its stdin (quit, crash), killed after 20 s.
- **[Port forwards](features/32-browser-and-ports.md)** listen only on the desktop computer's loopback. The node opens no listener for them. Stopping a forward closes it and removes its saved record. Disabling one closes it and keeps the record, which neither startup nor reconnection restores. After either peer finishes sending, the other has up to five minutes to finish its reply.
  - The built-in hub expires automatic forwards after `browser.forwardIdle` and restores manual forwards from its database on startup or plugin reactivation. Machine removal clears its forwards. Turning off the plugin or stopping the hub closes its listeners and active streams.
  - A paired desktop expires automatic forwards after 30 minutes idle. It restores manual forwards from `remote-forwards.json` when the same device reconnects to the hub. A temporary disconnect drops streams and suspends listeners. App exit closes listeners. Revocation or hub removal retires the listeners and their saved records. See the profile recovery rule below if the file cannot be updated.
- **[Remote access](features/46-remote-mode.md)** keeps `client.sock` open on Linux and macOS for the life of a headless hub or while `remote.ssh` is enabled on a desktop hub. The WSS listener and Cloud signaling connection last while published. The WebRTC helper runs from the first offer until 60 seconds after its last session. Device revocation, transport loss and hub exit end sessions. A phone that proves liveness can replace its own older sessions.
- **[Live whiteboards](features/51-whiteboard.md)**: one session per open board in the workspace Extension Host, with the windows showing it and the one that draws. It ends after a final write when the last window showing the board leaves, at once when the board is deleted (dropping strokes not yet stored), and after a final write when the plugin is turned off or the hub stops. Who draws is kept only in memory: it ends when the board loses focus in that window or the window stops showing it, on takeover (a window that does not let go loses it after two seconds), or when its connection ends. Images uploaded for an open board stay in memory until its session ends (those no element references at most the board's size limit, so all of them at most about twice it) and are stored only while an element references them; strokes and images are stored in the board's row, which stays until the board is deleted.
- **Local AI workers** (`veldr-llama-worker`, `veldr-speech-worker`, never on machines): started on first use; exit after 5 minutes idle, when their model or runtime is removed, or with the hub.
- **AI subscription runs** (`claude`, `codex app-server`, Pi and ACP agents for the AI assistant): each in its own process group in a fresh 0700 scratch directory under `<run>/ai-oneshot/`; ends with its reply, an abort, its timeout or the hub (an ACP agent may stay warm a minute for the next task). The directory is removed with the run, a stale one after an hour when the hub starts.
  For Pi, select a built-in `provider/model` and use a literal API key in an owner-only `auth.json` in the hub user's Pi agent directory. OAuth sign-ins and key commands can still be used by interactive Pi but are unavailable to these runs.
- **Database viewer sessions**: closed after `databases.sessionIdle`, when their connection changes or is deleted, when the plugin is turned off, or with the hub.
- **The desktop app's views** (VS Code and browser tabs): hidden ones freeze after 2 minutes and unload after 15 unless they play audio, have DevTools open or download; closed ones go at once. The macOS Secure Enclave helper runs once per question, killed after 2 minutes.
- **In the hub's memory** (pairing codes, collaboration waits and approvals, agent collaboration's openings and activity, phone notifications waiting for the Cloud's relay, and the diagnostic ring buffer): each bounded in count and size and timed out or ring-evicted, gone when the hub stops; the desktop shell and UI keep their own bounded in-memory diagnostic rings as well; a notification that failed is not retried ([53](features/53-mobile-pwa.md#notifications)).
- **Dependency update check**: daily, only while `deps.channel` is not `pinned` and `deps.autoCheck` is on.

Each node keeps one in-memory cancellation timing per scan or compilation pool for the lifetime of the requesting Hub connection. A newer cancellation replaces the observation and its optional random correlation key. The key never enters the exported timeline. It contains no paths, input, or user identifiers. The next diagnostic reply carries the snapshot without further polling.

The Output panel retains its local diagnostic timeline in memory for up to 15 minutes, subject to its event and byte bounds. Clearing UI diagnostics clears that timeline. Compression runs in memory. Saving a report explicitly creates a gzip file in the chosen download location. The user controls its retention. Review any selected messages before copying or saving. Remove any clipboard history and saved report when no longer needed.

### On disk

On machines (the node's housekeeping runs at its start and daily):

- **Machine builds** (`~/.veldr/agent/<build>/`): put in place only with the expected SHA-256; removed unused for 14 days (a running node touches its own); scratch `.upload.*` files after an hour; content-addressed resumable build partials (`.partial.<sha256>`) after 24 hours when unlocked. Housekeeping removes installation locks when their holder exits or after 30 minutes without an identifiable holder. A live installer retains its lock regardless of age.
- **A host's directory** (`<data>/hosts/<host>/`): touched by each node; another host's loses all but its executables after 30 days unused and goes whole after 180. Its executables (`pty-holder`, the QUIC helper, `hc/herdr-core`) are exempt from the 30-day sweep so a running terminal core or legacy stop path keeps its binary on disk; running programs keep the file they started from until replaced by a newer build or stopped.
- **The terminal core's database** (`<data>/termcore-<host id>.db`): owned by the instance's built-in core on that host; the `legacy_import_v1` offline import fingerprint is overwritten on the next import and expires with this database. A replacement shell's marker is scoped to its PID and creation time. It is overwritten on replacement and removed with the terminal record. A node adopting an older build’s records prunes obsolete markers. The live row retains only the latest termination request for its program until exit or replacement. A failed exit update leaves the matching holder record for reconciliation on the next adoption. Finished terminals' records go a day after they finished; another host's database after 180 days unused, since its `pty-holder`s may run on without a node. Node housekeeping never touches herdr-core's own state (`~/.local/state/herdr-core/`); it stays until the user removes it.
- **code-server** (`~/.veldr/code-server/`): versions unused for 14 days; logs after 7 days; an interrupted install after a day.
- **Agent SDK** (`<data>/claude-agent-sdk/<version>/`): unused for 14 days.
- **Program windows' files** (Xvfb packages in the host directory, `~/.veldr/video/`, `~/.veldr/gpupick/`, `<data>/gui/`): unused for 14 days. Display and code-server logs are replaced at each start and cut at 1 MiB.
- **Uploads**. Unleased temporary files beside the destination go when the upload ends or their writer exits. The node keeps leased transfers for 24 hours across disconnects and idle exits, up to 32 GiB per host, evicting the oldest leases first. Explicit cancellation (`DELETE .../uploads/:uploadId`) discards the transfer. Unleased files left in `<data>/staging/` after a crash and pasted files in `<data>/uploads/` expire after 7 days. The node uses records in `<data>/hosts/<host>/pending/` to verify staging files. Replaced files and older uploads without a recorded identity require manual inspection. Restart such transfers from the beginning. Dropped files and the Trash belong to the user.
- **Commands** (`<data>/bin/`): rewritten at each node's start; the user's shell startup files are never written.
- **Machine database** (`<data>/machine-<host>.db`): terminal history within the `history.*` settings, removed with its terminal or when capture is turned off ([36](features/36-terminal-history.md)). Usage log records age out after 90 days. Usage and chat share charges retained for 90 days from first successful pricing per hub. An expired charge can be estimated again on the next eligible read.
- **Chat journal** (`<data>/chat-<host>.db`): within the `chat.max*` settings; closed chats after `chat.retentionDays`, a deleted chat at once. Terminal sessions remain independent. The host removes its private Pi history in `<data>/pi-chat/<chat>/` when it removes that chat, including on retention expiry.
- **Records of chat agents** (`<run>/chat-agents/`): go with their process group; an unreadable one after a day.
- **Managed agent configuration** (`<data>/collab-config/`): the last 3 activated versions and their read-only rendered agent directories (`rendered/<version>/`, pruned alongside retired versions and during node housekeeping); staging leftovers after an hour.
- **Credentials of the AI usage plugin**: the DeepSeek key (`<data>/usage/deepseek.key`) until removed in the panel; Kimi Code's files are Kimi Code's, which the plugin renews; Grok's are Grok's, which only its CLI renews.
- **Other hosts' databases and chat host logs** on a shared home: after 30 days unopened ([40](features/40-shared-homes.md)).

On the hub's host:

- **Caches** (`~/.veldr/cache/` with the machines' builds and the Agent SDK, `<data>/artifacts/`): unused artifacts go after 14 days; incomplete resumable `.part` and `.part.json` files go after 24 hours. `veldr update` removes its archive (`~/.veldr/cache/update/`) once installed; the desktop app keeps the installer of the next version only, in `updates/` of its user data.
- **Hub database** (`hub-<host>.db`): the vault's access log keeps the last 1000 releases and 500 other records; the AI review cache 30 days and 1 GiB; dictation habits 20 per user and 30 days; Git review queue marks 20 000 per repository and 200 000 in all (dropped with their machine); agent collaboration's messages and ended sessions 7 days; pending pair requests 24 hours; each user's hidden agent sessions 500 per user (the oldest are listed again), until shown again or their machine is removed; the managed config's list of versions until removed (its commit stays in the repository); paired devices and providers' model lists until removed or replaced. On upgrade the hub discards previously unscoped provider model lists. Refresh the list in AI Providers while online to repopulate it. A legacy credential without a private cache key uses a temporary binding until the next explicit credential save. Older hubs cannot reuse the new cache rows.
- **Local AI models and runtime** (`veldr/models/`, `veldr/ai-runtime/` in the user cache directory): the active version stays until removed in the settings, and superseded versions are pruned once a newer one activates; incomplete resumable `.part` / `.part.json` files in `.tmp/` are pruned after 24 hours and deleted immediately on explicit cancellation; never on machines.
- **Audit logs**: the desktop app's `audit.log` rotated at 5 MiB with one earlier file; `--audit-log` grows until you rotate it.
- **Cloud** retains a hub registration until sign-out, revocation or account deletion. The desktop keeps an encrypted account session until sign-out or an authentication refusal and an encrypted device key per Cloud entry until removal. Pairing windows expire within five minutes and close on cancellation or decision. Cloud periodically removes expired service sessions.
- **Identity and credentials** (`hub-identity.json`; `hub-wss.json`, certified again with the same key before it expires; `hub-cloud.json`, removed on sign-out or when the Cloud URL changes): until removed.
- **Commit locks and staged temp files** (`.commit.lock`, `.<name>.json-<12 hex>`, `.<name>.key-<12 hex>`, `..<bundle>.commit.json-<12 hex>` in `<data>/`): `.commit.lock` is a persistent 0-byte 0600 SQLite lock file reused for the lifetime of the directory (released by the OS on exit; requires NFS locking rather than `nolock` on shared homes). Atomic saves remove their staged temp files on completion; on hub startup, owned 0600 staged temp files matching that pattern, older than 1 hour, and not referenced by a surviving `.databases.commit.json` / `.providers.commit.json` journal are pruned automatically (failing closed if any surviving journal is corrupt or unreadable).
- **Desktop forward and download records**. If `remote-forwards.json` or `downloads.json` is incomplete, unsupported, unreadable or replaced externally, the app preserves the file. It can still use recognized entries from a supported version. Changes to the affected list last only for this run. Quit the app, back up its profile and restore a complete file from a compatible version before restarting. Check for previously stopped forwards before reconnecting.
- **The desktop app's profile**: the favicon and Web App icon caches and the download records are bounded, the oldest dropped first; remote forwards go when stopped or with their hub, disabled ones included; the shell attempts to clear storage after an explicit profile deletion or unpairing. Unlisted directories survive startup, including interrupted removals. Restore the desktop shell and its built-in hub from the same build. A Web App profile's cleanup receipt lasts for one attempt and expires with a catalog change or a restart of the app. If a partition or its parent changes identity during cleanup, the shell leaves the replacement in place. Before it moves a partition away, the shell writes an owner-only record `<userData>/Partitions/.reclaim-<16 hex>.json` of the directory's identity; a removal that stops part-way (a crash, a failed rename, a locked file) leaves the partition under `.kept-<16 hex>` or `.reclaim-<16 hex>` beside that record. On the next desktop startup the shell deletes these two directories only while they are directories with the identity their record names, creation time included, then the record once neither remains; a record with neither directory is deleted too. It never deletes a staging directory whose record is missing or unreadable or names another identity (such as a replacement that could not be moved back), nor one whose file system reports no creation time, where device and inode alone could match a directory created later: quit the app, confirm that no pairing or profile uses it, then delete it and its record manually. An incomplete Hub list leaves remote connections and pairing unavailable. Quit the app, back up its profile and restore a complete, supported `hubs.json` or `web-apps.json` before restarting. A new pairing cannot reuse an unverified retained directory. For recovery, move that directory to a separate protected backup while the app is stopped. Do not merge it with a different pairing. Remove a retained partition manually only after confirming its identity and that no current pairing or profile uses it.
- **The Cloud** (Cloudflare): a cron every 15 minutes prunes expired sessions, device codes, pairing sessions, leases, signaling tickets, push deliveries and rate-limit windows; each online hub's `HubSignalingDO` runs a 5-minute alarm while connected to reconcile lost disconnects and deletes it once offline.
