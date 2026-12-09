# veldr

English | [简体中文](README.zh-CN.md)

A desktop-first, multi-machine, agent-native IDE: the terminals, coding agents and files of your local and remote machines in one app. A hub you run yourself, inside the desktop app or headless on a server, reaches the machines over ssh; desktop apps and phones reach the hub end-to-end encrypted. Terminals live on their machines and keep running when the app closes.

![A workstation and GPU server in one window: Claude Code waiting in the agent inbox, with an agent chat and terminal in split panes and a GPU monitor](docs/images/overview.png)

## Features

- **Terminals.** Ghostty's terminal library, compiled to WebAssembly and drawn with WebGL, emulates each terminal, with the kitty keyboard protocol, mouse, IME, scrollback, find and OSC 52 copy ([26](docs/features/26-web-terminals.md)).
- **Workspaces, tabs and splits.** One layout per machine, shared by every window and client; drag, split, pin, move a tab into a window of its own, and undo a close with its programs still running ([04](docs/features/04-layout-and-keyboard.md)).
- **Keys left to the programs.** The few default shortcuts leave nearly every key to the terminal; every key can be rebound or unbound ([04](docs/features/04-layout-and-keyboard.md)).
- **Terminals that outlive the app.** Each terminal lives in a small process on its machine, so programs keep running while the app, the hub or the machine's node stops or upgrades ([21](docs/features/21-terminal-core.md)). After a machine restarts, its tabs come back as shells in their directories, and Claude Code, Codex and Antigravity resume their sessions ([33](docs/features/33-workspace-restore.md)).
- **Multi-machine.** Add any host of `~/.ssh/config` or any ssh target: one ssh connection per machine, nothing to install beforehand and no network port opened there ([02](docs/features/02-multi-machine-transport.md)). Cluster nodes sharing one home directory stay separate machines ([40](docs/features/40-shared-homes.md)).
- **Agent-native.** An inbox of the agents that wait for you or finished, on every machine, with notifications; Claude Code, Codex, Antigravity, Gemini, OpenCode and more are detected in terminals, with their sessions' context usage ([07](docs/features/07-agent-native-workflow.md), [35](docs/features/35-agent-native-view.md)).
- **Chats.** A tab can be a chat with Claude Code, Codex, Antigravity, Kimi Code or Grok running headless on any machine: Markdown with formulas and diagrams, permissions and questions answered in cards, images and files, queued messages, side chats, fork, rewind and switching agents. A session moves between a terminal and a chat either way ([37](docs/features/37-agent-chats.md)).
- **Terminal history.** Opt in per machine and each terminal shows its earlier output above the new shell after the terminal core restarts ([36](docs/features/36-terminal-history.md)).
- **VS Code.** Optional plugin: code-server per machine as a pane beside the terminals, installed from the hub's host without internet on the machines ([05](docs/features/05-vscode-panes.md)).
- **Program windows.** Windows of programs on remote Linux machines (matplotlib, MuJoCo, Isaac Sim) open in app windows, drawn on the machine's GPU where there is one and streamed only while you look at them ([14](docs/features/14-gui-windows.md)).
- **Quick Look.** ⌘/Ctrl-click a path in a terminal to preview images, video, audio, PDFs, code or Markdown beside it, shown anew when a build writes the file again ([06](docs/features/06-quick-look-and-files.md)).
- **Files to and from machines.** Paste or drop files into a pane to upload them; download any path, folders as zip archives ([06](docs/features/06-quick-look-and-files.md)).
- **`veldr` in every terminal.** `veldr FILE` in a terminal the app started opens the file in your window's editor, as VS Code's `code FILE` does ([49](docs/features/49-terminal-command.md)).
- **Formulas.** Rest the pointer on a LaTeX formula an agent printed to see it typeset and copy its source ([19](docs/features/19-formulas-in-panes.md)).
- **File explorer.** A tree of the machine's files that follows the focused terminal, and an editor whose saves never overwrite a change made on the machine ([28](docs/features/28-file-explorer.md)).
- **Git.** VS Code's Source Control and Git Graph without VS Code, for the focused pane's repository on any machine ([31](docs/features/31-git.md)); a review queue walks the branch's history hunk by hunk, each with a one-sentence AI summary, and keeps what you marked reviewed on the hub for all your devices ([31](docs/features/31-git.md#review-queue)).
- **Project search.** Find text in a folder on any machine, as VS Code's search view does ([41](docs/features/41-project-search.md)).
- **Browser and port forwards.** Browser tabs show a machine's `localhost` services through port forwards made when you open them, with Web Apps pinned in the sidebar and separate identity profiles ([32](docs/features/32-browser-and-ports.md), [45](docs/features/45-web-apps.md)).
- **System monitor and task manager.** CPU, memory, GPUs, network, disks and a process tree of each machine ([34](docs/features/34-system-monitor.md)).
- **Whiteboard.** Excalidraw boards in tabs, kept by the hub ([51](docs/features/51-whiteboard.md)).
- **Database viewer.** Optional plugin: tables and rows of PostgreSQL, MySQL and MongoDB connections and of SQLite files on any machine, read-only until you turn editing on ([50](docs/features/50-database-viewer.md)).
- **Variable vault.** API keys encrypted under your passphrase on the hub's computer, read by coding agents through an MCP server with your approval or injected into new terminals and chats ([30](docs/features/30-variable-vault.md)); it can also remember an SSH machine's password ([02](docs/features/02-multi-machine-transport.md)).
- **AI usage.** What the AI subscriptions signed in on your machines have left, and what your sessions cost at API prices ([29](docs/features/29-ai-usage.md)).
- **AI providers.** One list of every way the app reaches a model (API endpoints, the coding agents signed in on the machines, local models), chosen per purpose ([44](docs/features/44-ai-providers.md)).
- **AI assistant.** Optional plugin: commit messages, diff review, explaining and translating selected text, inline completion and voice dictation ([43](docs/features/43-ai-assistant.md)).
- **Agent collaboration.** Turned on per workspace: the chats started there get an MCP server to message one another and work with the workspace's terminals and the desktop app's browser tabs, under permissions and approvals you control, and shared Git-versioned agent configuration that never touches `$HOME` ([47](docs/features/47-agent-collab.md), [48](docs/features/48-agent-browser-cdp.md)).
- **Plugins.** Features that come as plugins can each be turned off in **Settings › Plugins** ([27](docs/features/27-plugins.md)).
- **Settings.** One searchable settings tab (language, themes, terminal font and colors, notifications, every shortcut), with values per machine, kept in JSON files on the hub's host that you can also edit by hand ([13](docs/features/13-settings-and-appearance.md)).
- **Remote access and several users.** Run a headless hub on an always-on Linux or macOS host, or publish the desktop app's, and connect paired desktop apps and phones to it; paired clients share terminals, layouts and chats, and grants decide what each user may see and do ([46](docs/features/46-remote-mode.md), [08](docs/features/08-web-access-and-security.md)).
- **Mobile PWA.** On a phone: what waits for you first, chats as the desktop app draws them, an agent CLI's terminal read as a chat, and the desktop's terminals with a key bar; phones paired through your Cloud get end-to-end encrypted lock-screen notifications when an agent waits or finishes ([53](docs/features/53-mobile-pwa.md)).

## Screenshots

Click a screenshot to see it at full size.

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/vscode.png"><img src="docs/images/vscode.png" width="100%" alt="The fixed nanoGPT project with train.py open in a VS Code pane"></a>
      <br><b>VS Code beside the terminals.</b> An agent's <code>path:line</code> can open in VS Code on the machine where the pane runs; the pane header opens its folder, its diff or Git Graph.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/windows.png"><img src="docs/images/windows.png" width="100%" alt="A fixed two-source interference plot from the GPU server, composed over the terminal that started it"></a>
      <br><b>Program windows.</b> A matplotlib window on a remote Linux machine opens in a dedicated app window, with mouse and keyboard.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/quicklook.png"><img src="docs/images/quicklook.png" width="100%" alt="A training loss curve previewed from the file explorer"></a>
      <br><b>Quick Look.</b> Preview images, video, audio, PDFs, code, Markdown or directories without leaving the workspace.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/chat.png"><img src="docs/images/chat.png" width="100%" alt="A training review with a diff and a file-change permission request in an agent chat"></a>
      <br><b>Chats.</b> Headless agents stream Markdown, formulas, tool results and diffs into the same layout as the terminals, with permissions answered in cards.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/files.png"><img src="docs/images/files.png" width="100%" alt="The nanoGPT file tree beside train.py in the editor"></a>
      <br><b>File explorer.</b> Follow the focused terminal's directory and edit code with conflict-safe saves.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/git.png"><img src="docs/images/git.png" width="100%" alt="Source Control beside a fixed commit graph and a train.py diff"></a>
      <br><b>Git.</b> Source Control, a branch and tag graph, and Monaco diffs work without VS Code.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/monitor.png"><img src="docs/images/monitor.png" width="100%" alt="CPU, memory, two GPUs, network, disk and training processes on the GPU server"></a>
      <br><b>System monitor and task manager.</b> Live machine resources and a searchable process tree share a pane.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/settings.png"><img src="docs/images/settings.png" width="100%" alt="The appearance settings with color themes and the plugin and keyboard navigation"></a>
      <br><b>Settings.</b> Search settings, choose appearance and themes, and configure plugins and keybindings.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/security.png"><img src="docs/images/security.png" width="100%" alt="Remote access settings: users and tag-based grants"></a>
      <br><b>Remote access.</b> Publish the hub over SSH, WSS or a Cloud you host, pair devices, and manage devices, users and grants in Settings.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/browser.png"><img src="docs/images/browser.png" width="100%" alt="The remote training dashboard in a browser pane with its port-forward list"></a>
      <br><b>Browser and port forwards.</b> Open a machine's localhost service through a loopback forward and inspect its listening and forwarded ports.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/search.png"><img src="docs/images/search.png" width="100%" alt="learning_rate results in Python files beside the matched source"></a>
      <br><b>Project search.</b> Search with filters and open a match in the editor.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/vault.png"><img src="docs/images/vault.png" width="100%" alt="The unlocked variable vault with three demonstration variables and no values shown"></a>
      <br><b>Variable vault.</b> Keep encrypted variables with per-machine access while their values stay hidden.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/usage.png"><img src="docs/images/usage.png" width="100%" alt="Fixed Claude, Codex, Kimi Code and Grok usage with daily cost charts"></a>
      <br><b>AI usage.</b> Compare subscription windows, resets, balances and API-equivalent spend across providers and machines.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/terminal-history.png"><img src="docs/images/terminal-history.png" width="100%" alt="Two restored terminals with their saved training and GPU output"></a>
      <br><b>Terminal history.</b> Restored workspaces keep their split layout and show saved output above each new shell.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/formula.png"><img src="docs/images/formula.png" width="100%" alt="A learning-rate formula in a terminal with its KaTeX popover"></a>
      <br><b>Formulas.</b> Rest the pointer on a LaTeX formula in a terminal to see it typeset and copy its source.
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/desktop.png"><img src="docs/images/desktop.png" width="100%" alt="The isolated desktop app showing a terminal, the file explorer and train.py"></a>
      <br><b>Desktop app.</b> The same workspaces and features run in the Electron shell with an in-process hub.
    </td>
  </tr>
</table>

The Mobile PWA on a phone, paired with the same hub:

<table>
  <tr>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-home.png"><img src="docs/images/mobile-home.png" width="100%" alt="The phone's home list: a chat's permission with Approve and Deny and Claude Code waiting, above the workspaces' chats, agents and terminals"></a>
      <br><b>What needs you</b> first, a permission answered from its row, then what is open in each workspace.
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-preview.png"><img src="docs/images/mobile-preview.png" width="100%" alt="Claude Code's preview: its transcript as a chat, with the bar that types into its terminal"></a>
      <br><b>An agent CLI's preview:</b> its transcript read as a chat, with a bar that types into the CLI.
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-terminal.png"><img src="docs/images/mobile-terminal.png" width="100%" alt="Claude Code asking for a permission in its terminal, with the key bar"></a>
      <br><b>The terminal and its keys</b> when the agent waits for an answer there.
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-chat.png"><img src="docs/images/mobile-chat.png" width="100%" alt="The training review chat with a diff, a formula and a permission card"></a>
      <br><b>A chat</b> as the desktop app draws it, its permission answered in a card.
    </td>
  </tr>
</table>

## Quick start

Download the [desktop app](#desktop-app) for macOS, Windows or Linux from [GitHub Releases](https://github.com/davidliyutong/veldr/releases); it brings its own hub. Add machines with **Add Machine…** in the sidebar: any host your OpenSSH client reaches.

To run a headless hub on an always-on Linux or macOS host, install the CLI into `~/.local/bin` (verified against the release's `SHA256SUMS`) and start it:

```bash
curl -fsSL https://veldr.app/cli/install.sh | sh
veldr
```

It opens no TCP port: desktop apps reach it over SSH, and [Remote access](#remote-access) says how to publish it otherwise. Pair a device in **Settings › Remote Access › Pair a Device**, which shows a one-time code and its QR code; a desktop app with an SSH login to the hub's host can also pair over SSH (`veldr pair`). On a phone, open the Mobile PWA you host ([deployment](docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare)) and pair it the same way.

To build from source you need Bun 1.4.5, Node.js 22.12+ and pnpm (`corepack enable`):

```bash
make deps && make build
dist/packages/veldr-$(scripts/platform.sh)/veldr --agent-dir dist/release
```

`make build` puts every platform's archive in `dist/release/`; without `--agent-dir` a hub built here serves only machines of its own platform. All flags are in [docs/reference.md](docs/reference.md).

## Download from GitHub Releases

Each release on [GitHub Releases](https://github.com/davidliyutong/veldr/releases) has the command line for Linux and macOS, the desktop app for macOS, Windows and Linux, and a `SHA256SUMS` file covering all of them:

| System | Command line (hub and machine side) | Desktop app |
| --- | --- | --- |
| macOS, Apple Silicon | `veldr-darwin-arm64.tar.gz` | `veldr-<version>-mac-arm64.dmg` or `.zip` |
| macOS, Intel | `veldr-darwin-amd64.tar.gz` | `veldr-<version>-mac-x64.dmg` or `.zip` |
| Linux x86-64 | `veldr-linux-amd64.tar.gz` | `veldr-<version>-linux-amd64.deb`, `veldr-<version>-linux-x86_64.AppImage` |
| Linux ARM64 | `veldr-linux-arm64.tar.gz` | `veldr-<version>-linux-arm64.deb`, `veldr-<version>-linux-arm64.AppImage` |
| Linux with musl (Alpine) | `veldr-linux-amd64-musl.tar.gz`, `veldr-linux-arm64-musl.tar.gz` | – |
| Windows x64 | – (the hub runs inside the desktop app) | `veldr-<version>-win-x64.exe` |

To install the command line by hand, check the archive against `SHA256SUMS` and run the executable inside it:

```bash
name=veldr-linux-amd64        # your archive's name without .tar.gz
base=https://github.com/davidliyutong/veldr/releases/latest/download
curl -fL -O "$base/$name.tar.gz" -O "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS    # macOS: shasum -a 256 -c --ignore-missing SHA256SUMS
tar -xzf "$name.tar.gz"
"./$name/veldr"
```

- For a particular release, replace `latest/download` with `download/<tag>`.
- On macOS, Gatekeeper refuses an executable from an archive a browser downloaded: download it with `curl` as above, or run `xattr -d com.apple.quarantine "$name.tar.gz"` before extracting it.
- Musl builds need `libstdc++` and `libgcc` (Alpine: `apk add libstdc++ libgcc`).
- To update, install a newer release over the old one; machines take the new version when the hub next connects, without closing their terminals.

## Desktop app

The desktop app (Electron, for macOS, Windows and Linux) has a built-in hub that opens no port until you publish it in **Settings › Remote Access**, and it connects to remote hubs too. The built-in hub keeps its state in `~/.veldr/`, as `veldr` run without `--instance` does, so only one of the two runs on a computer at a time. There are no automatic updates: install a newer release over the old one.

- **macOS:** drag the app from the DMG to Applications. If macOS says it cannot check the app for malicious software, Control-click the app and choose **Open** (on macOS 15 and later: **Open Anyway** under System Settings → Privacy & Security). For terminals to open Desktop, Documents, Downloads or external disks, grant Full Disk Access under **Settings › Terminal**; a build signed ad hoc needs the grant again after each update.
- **Windows:** run the setup; at SmartScreen choose **More info** → **Run anyway**. The app reaches SSH machines only (no local terminals), through Windows' OpenSSH Client, and cannot sign in with a password there: accept each host key once with `ssh -F "$env:USERPROFILE\.veldr\ssh_config" <target>` (the app keeps its own known hosts, apart from yours) and load your key into the ssh agent (`ssh-add`).
- **Linux:** `sudo apt install ./veldr-<version>-linux-amd64.deb`; on Ubuntu 24.04 and later use the deb, since Chromium's sandbox cannot start in the AppImage there. The AppImage needs `chmod +x` and FUSE 2 (`libfuse2`, `libfuse2t64` on Ubuntu 24.04).

To build the app for the system you are on:

```bash
make desktop-app                 # the unpacked app in dist/desktop/
make desktop-dist                # this system's installers
make desktop-install             # macOS: the .app, copied into /Applications
```

Paths, signing and isolated development: [docs/deployment.md](docs/deployment.md#desktop-app).

## Remote access

Hubs open no TCP port by default, embed no Cloud URL and serve no web UI to browsers. An administrator publishes a hub in **Settings › Remote Access**, the same for `veldr serve` and the desktop app's built-in hub: over SSH (Linux and macOS hosts), on a direct WSS endpoint (phones need a certificate their browser trusts), or through a Cloud you host on Cloudflare ([deployment](docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare)), which reaches phones across NATs over WebRTC. Whatever carries it, every session is end-to-end encrypted and authenticated with Noise IK.

A device pairs with a one-time code or a Cloud QR code, and the administrator approves it after comparing the key fingerprint both screens show. What each user may do comes from tag-based grants in the hub's database, never from a flag; a new database gives every user full access, and phones are limited to the inbox, chats and terminals. `--audit-log` records security-relevant events (the built-in hub keeps them in `~/.veldr/audit.log`). See [docs/deployment.md](docs/deployment.md#remote-mode-hublink), [46](docs/features/46-remote-mode.md) and [SECURITY.md](SECURITY.md).

## Air-gapped networks

Machines need no internet access: the hub brings them over ssh what they cannot download themselves (their build, code-server and its extensions, the Agent SDK of Claude Code's chats), and every download is verified by its digest. The AI usage plugin asks the AI providers from the machines, so it needs their internet access. If the hub's host is offline too, run `veldr fetch-assets DIR` on a connected computer, carry `DIR` over and start the hub with `--offline --seed-dir DIR`; for machines of another platform than the hub's, add `--agent-dir` with a directory holding the release's `SHA256SUMS` and their archives. Details in [docs/deployment.md](docs/deployment.md#air-gapped-networks).

## Documentation

- [docs/reference.md](docs/reference.md) – flags, shortcuts, environment, files
- [docs/deployment.md](docs/deployment.md) – headless hubs, remote mode, self-hosting the Cloud and the Mobile PWA, air-gapped installs, remote resources, services
- [cloud/README.md](cloud/README.md) and [mobile/README.md](mobile/README.md) – the Cloud's variables and secrets, the Mobile PWA on other static hosts
- [docs/architecture.md](docs/architecture.md) – components and protocols
- [docs/features/](docs/features/README.md) – one design document per feature, with the alternatives considered
- [SECURITY.md](SECURITY.md) – threat model and reporting

## Development

```bash
make dev-desktop   # desktop app from source (hot-reloaded UI, auto-restarting dev hub)
make dev-hub       # compiled headless hub with --instance dev
make check test    # before sending a PR
```

See [CONTRIBUTING.md](CONTRIBUTING.md); coding agents start with [AGENTS.md](AGENTS.md).

## Contributing

Issues and pull requests are welcome, in English or Chinese. Please read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md) first.

## License

[MIT](LICENSE). Third-party licenses: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) (the hub's Bun runtime and npm packages) and `/licenses.md` served by the desktop app (the web UI bundle, with Ghostty's terminal library (MIT), KaTeX and the JetBrains Mono font). The hub embeds [herdr-core](https://github.com/herdrdev/herdr-core) (Apache-2.0) for machines; release archives carry its license and notices in `licenses/herdr-core/`. The machine side carries herdr's agent detection rules (Apache-2.0, [licenses/herdr-detect/](licenses/herdr-detect/)), and the hub the video encoder for Linux machines (FFmpeg, LGPL-2.1, with libvpx, libva and libdrm; [licenses/encoder/](licenses/encoder/)). code-server and Git Graph retain their own licenses and are downloaded at runtime. Git Graph restricts derivative distribution and does not clearly grant general redistribution of the original; it is excluded from public release packages.
