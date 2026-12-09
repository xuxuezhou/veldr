# veldr

[English](README.md) | 简体中文

桌面优先、多机器、为智能体而设计的 IDE：在一个应用里使用本机与远端机器上的终端、编程智能体和文件。
由你自己运行的 Hub（在桌面应用内，或以无头方式运行在服务器上）通过 ssh 连接各台机器；桌面应用和手机经端到端加密连接 Hub。
终端运行在各自的机器上，关闭应用后仍继续运行。

> 以英文版 README 为准；参数、快捷键等参考资料只有英文版，见 [docs/reference.md](docs/reference.md)。

![一个窗口里的工作站和 GPU 服务器：agent 收件箱里 Claude Code 在等待处理，分屏里是对话和终端，旁边是 GPU 监控](docs/images/overview.zh-CN.png)

## 功能

- **终端**：编译成 WebAssembly 的 Ghostty 终端库模拟每个终端，并用 WebGL 绘制；支持 kitty 键盘协议、鼠标、输入法、滚动回看、查找和 OSC 52 复制（[26](docs/features/26-web-terminals.md)）。
- **工作区、标签页和分屏**：每台机器一份布局，所有窗口和客户端共享；可以拖动、分屏、固定，把标签页移到独立窗口，关闭后还能撤销，原来的程序仍在运行（[04](docs/features/04-layout-and-keyboard.md)）。
- **按键留给程序**：默认快捷键很少，几乎所有按键都留给终端；每个快捷键都可以重新绑定或取消（[04](docs/features/04-layout-and-keyboard.md)）。
- **终端比应用活得久**：每个终端由所在机器上的一个小进程托管，应用、Hub 或机器上的节点停止或升级时，程序都继续运行（[21](docs/features/21-terminal-core.md)）。
  机器重启后，标签页恢复为各自目录里的 shell，Claude Code、Codex 和 Antigravity 回到各自的会话（[33](docs/features/33-workspace-restore.md)）。
- **多机器**：可以添加 `~/.ssh/config` 里的任意主机或任意 ssh 目标：每台机器一条 ssh 连接，无需预先安装任何东西，也不在机器上开放网络端口（[02](docs/features/02-multi-machine-transport.md)）。
  共用同一个主目录的集群节点仍是各自独立的机器（[40](docs/features/40-shared-homes.md)）。
- **为智能体而设计**：汇总所有机器上等待你或已完成的智能体，并发出通知；能在终端里识别 Claude Code、Codex、Antigravity、Gemini、OpenCode 等，并显示其会话的上下文用量（[07](docs/features/07-agent-native-workflow.md)、[35](docs/features/35-agent-native-view.md)）。
- **对话**：标签页可以是与 Claude Code、Codex、Antigravity、Kimi Code 或 Grok 的对话，智能体在任意机器上不经终端运行：含公式和图表的 Markdown、在卡片里回答的权限请求和提问、图片和文件、排队消息、旁聊、分叉、回退和切换智能体。
  会话可以在终端和对话之间双向切换（[37](docs/features/37-agent-chats.md)）。
- **终端历史**：为某台机器开启后，终端服务重启后，每个终端会在新 shell 上方显示之前的输出（[36](docs/features/36-terminal-history.md)）。
- **VS Code**：可选插件：每台机器一个 code-server，作为窗格显示在终端旁边，由 Hub 所在主机安装，机器无需外网（[05](docs/features/05-vscode-panes.md)）。
- **程序窗口**：远端 Linux 机器上程序的窗口（matplotlib、MuJoCo、Isaac Sim）在应用窗口中打开；机器有 GPU 时用 GPU 绘制，只在你看着时传输（[14](docs/features/14-gui-windows.md)）。
- **快速预览**：在终端里 ⌘/Ctrl+点击路径，即可在旁边预览图片、视频、音频、PDF、代码或 Markdown；构建重新写出文件后，预览随之更新（[06](docs/features/06-quick-look-and-files.md)）。
- **与机器互传文件**：把文件粘贴或拖到窗格里即可上传；任何路径都可以下载，文件夹打包成 zip（[06](docs/features/06-quick-look-and-files.md)）。
- **每个终端里都有 `veldr`**：在应用启动的终端里运行 `veldr FILE`，就会在你的窗口的编辑器里打开该文件，就像 VS Code 的 `code FILE`（[49](docs/features/49-terminal-command.md)）。
- **公式**：鼠标停在智能体输出的 LaTeX 公式上，即可看到排版后的公式并复制源码（[19](docs/features/19-formulas-in-panes.md)）。
- **文件资源管理器**：跟随当前终端的机器文件树，以及保存时绝不覆盖机器上修改的编辑器（[28](docs/features/28-file-explorer.md)）。
- **Git**：不用 VS Code 也有 VS Code 的源代码管理和 Git Graph，作用于任意机器上当前窗格所在的仓库（[31](docs/features/31-git.md)）。
  审查队列逐个 hunk 过一遍当前分支的历史，每个 hunk 附一句 AI 摘要，标记为已审查的内容保存在 Hub 上，你的所有设备都能看到（[31](docs/features/31-git.md#review-queue)）。
- **项目搜索**：像 VS Code 的搜索视图一样，在任意机器上的文件夹中查找文本（[41](docs/features/41-project-search.md)）。
- **浏览器与端口转发**：浏览器标签页通过打开时才建立的端口转发显示机器 `localhost` 上的服务，还有固定在侧栏的 Web Apps 和相互隔离的身份（[32](docs/features/32-browser-and-ports.md)、[45](docs/features/45-web-apps.md)）。
- **系统监控与任务管理器**：每台机器的 CPU、内存、GPU、网络、磁盘和进程树（[34](docs/features/34-system-monitor.md)）。
- **白板**：标签页中的 Excalidraw 白板，由 Hub 保存（[51](docs/features/51-whiteboard.md)）。
- **数据库查看器**：可选插件：查看 PostgreSQL、MySQL 和 MongoDB 连接以及任意机器上 SQLite 文件中的表和数据行，开启编辑前保持只读（[50](docs/features/50-database-viewer.md)）。
- **变量库**：API 密钥用你的主口令加密，保存在 Hub 所在电脑上，编程智能体经你批准后通过 MCP 服务器读取，也可以注入新建的终端和对话（[30](docs/features/30-variable-vault.md)）。
  它还能记住 SSH 机器的密码（[02](docs/features/02-multi-machine-transport.md)）。
- **AI 用量**：各机器上已登录的 AI 订阅还剩多少，以及你的会话按 API 价格折算的费用（[29](docs/features/29-ai-usage.md)）。
- **AI 提供方**：应用调用模型的所有方式（API 端点、各机器上已登录的编程智能体、本地模型）集中在一个列表里，按用途选择（[44](docs/features/44-ai-providers.md)）。
- **AI 助手**：可选插件：提交说明、差异审查、解释和翻译选中的文字、行内补全和语音听写（[43](docs/features/43-ai-assistant.md)）。
- **智能体协作**：按工作区开启：在该工作区开始的对话会获得一个 MCP 服务器，可以互相发消息，并在你控制的权限和审批下使用该工作区的终端和桌面应用的浏览器标签页；还有用 Git 管理版本、不修改 `$HOME` 的共享智能体配置（[47](docs/features/47-agent-collab.md)、[48](docs/features/48-agent-browser-cdp.md)）。
- **插件**：以插件形式提供的功能都可以在「设置 › 插件」中单独关闭（[27](docs/features/27-plugins.md)）。
- **设置**：一个可搜索的设置标签页（界面语言、主题、终端字体和配色、通知、所有快捷键），每台机器可以有自己的值；保存在 Hub 所在主机上的 JSON 文件里，也可以直接手改（[13](docs/features/13-settings-and-appearance.md)）。
- **远程访问与多用户**：在常开的 Linux 或 macOS 主机上运行无头 Hub，或发布桌面应用的内置 Hub，让已配对的桌面应用和手机连接。
  已配对的客户端共享终端、布局和对话，每个用户能看到和做什么由授权决定（[46](docs/features/46-remote-mode.md)、[08](docs/features/08-web-access-and-security.md)）。
- **Mobile PWA**：在手机上，需要处理的事项排在最前，对话与桌面应用中一样，终端里的智能体 CLI 读成对话，桌面的终端带快捷键栏。
  经你的 Cloud 配对的手机会在智能体等待或完成时收到端到端加密的锁屏通知（[53](docs/features/53-mobile-pwa.md)）。

## 截图

点击截图可查看原图。

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/vscode.zh-CN.png"><img src="docs/images/vscode.zh-CN.png" width="100%" alt="固定的 nanoGPT 项目，VS Code 窗格中打开了 train.py"></a>
      <br><b>VS Code 就在终端旁边：</b>智能体输出里的 <code>路径:行号</code> 可以在窗格所在机器的 VS Code 里打开；窗格标题栏上的按钮可以打开它的文件夹、diff 或 Git Graph。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/windows.zh-CN.png"><img src="docs/images/windows.zh-CN.png" width="100%" alt="GPU 服务器上固定的双源干涉图，合成在启动它的终端画面上"></a>
      <br><b>程序窗口：</b>远端 Linux 机器上 matplotlib 打开的窗口，会出现在独立的应用窗口里，支持鼠标和键盘。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/quicklook.zh-CN.png"><img src="docs/images/quicklook.zh-CN.png" width="100%" alt="从文件资源管理器里预览一张训练 loss 曲线"></a>
      <br><b>快速预览：</b>不用离开工作区即可预览图片、视频、音频、PDF、代码、Markdown 或目录。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/chat.zh-CN.png"><img src="docs/images/chat.zh-CN.png" width="100%" alt="训练审查对话，包含 diff 和修改文件的权限请求"></a>
      <br><b>对话：</b>不经终端运行的智能体把 Markdown、公式、工具结果和 diff 流式写入与终端相同的布局，权限请求在卡片中回答。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/files.zh-CN.png"><img src="docs/images/files.zh-CN.png" width="100%" alt="nanoGPT 文件树和编辑器里的 train.py"></a>
      <br><b>文件资源管理器：</b>跟随当前终端的目录，在编辑器中安全保存，不覆盖机器上同时发生的修改。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/git.zh-CN.png"><img src="docs/images/git.zh-CN.png" width="100%" alt="源代码管理面板、固定的提交图和 train.py 的 diff"></a>
      <br><b>Git：</b>不用 VS Code 也能使用源代码管理、分支与标签图和 Monaco diff。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/monitor.zh-CN.png"><img src="docs/images/monitor.zh-CN.png" width="100%" alt="GPU 服务器的 CPU、内存、两块 GPU、网络、磁盘和训练进程"></a>
      <br><b>系统监控与任务管理器：</b>实时机器资源和可搜索的进程树显示在同一个窗格里。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/settings.zh-CN.png"><img src="docs/images/settings.zh-CN.png" width="100%" alt="外观设置里的配色主题，以及插件和快捷键导航"></a>
      <br><b>设置：</b>搜索设置，选择外观和主题，配置插件和快捷键。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/security.zh-CN.png"><img src="docs/images/security.zh-CN.png" width="100%" alt="远程访问设置：用户与按标签授权"></a>
      <br><b>远程访问：</b>在设置中通过 SSH、WSS 或你自建的 Cloud 发布 Hub、配对设备，并管理设备、用户和授权。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/browser.zh-CN.png"><img src="docs/images/browser.zh-CN.png" width="100%" alt="浏览器窗格里的远端训练仪表盘和端口转发列表"></a>
      <br><b>浏览器与端口转发：</b>通过回环端口转发打开机器 localhost 上的服务，并查看监听和已转发的端口。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/search.zh-CN.png"><img src="docs/images/search.zh-CN.png" width="100%" alt="Python 文件中的 learning_rate 搜索结果和匹配的源码"></a>
      <br><b>项目搜索：</b>使用筛选条件搜索，并在编辑器里打开匹配项。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/vault.zh-CN.png"><img src="docs/images/vault.zh-CN.png" width="100%" alt="已解锁的变量库，包含三个演示变量，未显示变量值"></a>
      <br><b>变量库：</b>加密保存变量并按机器授权，变量值保持隐藏。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/usage.zh-CN.png"><img src="docs/images/usage.zh-CN.png" width="100%" alt="固定的 Claude、Codex、Kimi Code 和 Grok 用量，以及每日费用图"></a>
      <br><b>AI 用量：</b>比较不同提供方和机器上的订阅窗口、重置时间、余额和按 API 价格折算的费用。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/terminal-history.zh-CN.png"><img src="docs/images/terminal-history.zh-CN.png" width="100%" alt="两个恢复后的终端，以及保存的训练和 GPU 输出"></a>
      <br><b>终端历史：</b>恢复的工作区保留分屏布局，并在每个新 shell 上方显示保存的输出。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <a href="docs/images/formula.zh-CN.png"><img src="docs/images/formula.zh-CN.png" width="100%" alt="终端里的学习率公式和 KaTeX 弹出预览"></a>
      <br><b>公式：</b>鼠标停在终端里的 LaTeX 公式上，即可查看排版并复制源码。
    </td>
    <td width="50%" valign="top">
      <a href="docs/images/desktop.zh-CN.png"><img src="docs/images/desktop.zh-CN.png" width="100%" alt="隔离的桌面应用，显示终端、文件资源管理器和 train.py"></a>
      <br><b>桌面应用：</b>同一套工作区和功能在 Electron 外壳中运行，Hub 在应用内运行。
    </td>
  </tr>
</table>

手机上的 Mobile PWA，与同一个 Hub 配对：

<table>
  <tr>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-home.zh-CN.png"><img src="docs/images/mobile-home.zh-CN.png" width="100%" alt="手机首页：对话的权限请求带批准和拒绝，Claude Code 在等待，下面是各工作区的对话、agent 和终端"></a>
      <br><b>需要你处理的</b>排在最前，权限请求在它那一行就能回答，下面是各工作区里打开的内容。
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-preview.zh-CN.png"><img src="docs/images/mobile-preview.zh-CN.png" width="100%" alt="Claude Code 的预览：会话记录显示成对话，底部输入栏把消息输入到它的终端"></a>
      <br><b>agent CLI 的预览：</b>会话记录读成对话，输入栏把消息输入到 CLI。
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-terminal.zh-CN.png"><img src="docs/images/mobile-terminal.zh-CN.png" width="100%" alt="Claude Code 在终端里请求权限，下方是快捷键栏"></a>
      <br><b>终端和快捷键栏：</b>agent 在终端里等你回答时显示。
    </td>
    <td width="25%" valign="top">
      <a href="docs/images/mobile-chat.zh-CN.png"><img src="docs/images/mobile-chat.zh-CN.png" width="100%" alt="训练评审对话，带 diff、公式和权限卡片"></a>
      <br><b>对话</b>与桌面应用里一样，权限请求在卡片里回答。
    </td>
  </tr>
</table>

## 快速开始

在 macOS、Windows 或 Linux 上从 [GitHub Releases](https://github.com/davidliyutong/veldr/releases) 下载[桌面应用](#桌面应用)即可开始使用，它自带 Hub。
用侧栏的「添加机器…」添加机器：OpenSSH 客户端能连到的任何主机都可以。

要在常开的 Linux 或 macOS 主机上运行无头 Hub，把 CLI 安装到 `~/.local/bin`（会用发布版本的 `SHA256SUMS` 校验）并启动：

```bash
curl -fsSL https://veldr.app/cli/install.sh | sh
veldr
```

它不开放任何 TCP 端口：桌面应用通过 SSH 连接它，其他发布方式见[远程访问](#远程访问)。
在「设置 › 远程访问 › 配对设备」中配对设备，这里会显示一次性配对码及其二维码；有该主机 SSH 登录权限的桌面应用也可以通过 SSH（`veldr pair`）配对。
在手机上打开你自己部署的 Mobile PWA（[部署说明](docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare)），以同样的方式配对。

从源码构建需要 Bun 1.4.5、Node.js 22.12+ 和 pnpm（`corepack enable`）：

```bash
make deps && make build
dist/packages/veldr-$(scripts/platform.sh)/veldr --agent-dir dist/release
```

`make build` 会把每个平台的压缩包放进 `dist/release/`；不带 `--agent-dir` 时，自己构建的 Hub 只能服务与它平台相同的机器。
全部参数见 [docs/reference.md](docs/reference.md)。

## 从 GitHub Releases 下载

[GitHub Releases](https://github.com/davidliyutong/veldr/releases) 上的每个版本都包含 Linux 和 macOS 的命令行程序、macOS、Windows 和 Linux 的桌面应用，以及覆盖所有文件的 `SHA256SUMS`：

| 系统 | 命令行程序（Hub 和机器端） | 桌面应用 |
| --- | --- | --- |
| macOS，Apple Silicon | `veldr-darwin-arm64.tar.gz` | `veldr-<version>-mac-arm64.dmg` 或 `.zip` |
| macOS，Intel | `veldr-darwin-amd64.tar.gz` | `veldr-<version>-mac-x64.dmg` 或 `.zip` |
| Linux x86-64 | `veldr-linux-amd64.tar.gz` | `veldr-<version>-linux-amd64.deb`、`veldr-<version>-linux-x86_64.AppImage` |
| Linux ARM64 | `veldr-linux-arm64.tar.gz` | `veldr-<version>-linux-arm64.deb`、`veldr-<version>-linux-arm64.AppImage` |
| 使用 musl 的 Linux（Alpine） | `veldr-linux-amd64-musl.tar.gz`、`veldr-linux-arm64-musl.tar.gz` | – |
| Windows x64 | –（Hub 在桌面应用内运行） | `veldr-<version>-win-x64.exe` |

手动安装命令行程序：用 `SHA256SUMS` 校验压缩包，再运行其中的可执行文件：

```bash
name=veldr-linux-amd64        # 你的压缩包名，不含 .tar.gz
base=https://github.com/davidliyutong/veldr/releases/latest/download
curl -fL -O "$base/$name.tar.gz" -O "$base/SHA256SUMS"
sha256sum -c --ignore-missing SHA256SUMS    # macOS：shasum -a 256 -c --ignore-missing SHA256SUMS
tar -xzf "$name.tar.gz"
"./$name/veldr"
```

- 要安装指定版本，把 `latest/download` 换成 `download/<tag>`。
- 在 macOS 上，用浏览器下载的压缩包里的程序会被 Gatekeeper 拒绝运行：请像上面一样用 `curl` 下载，或在解压前运行 `xattr -d com.apple.quarantine "$name.tar.gz"`。
- musl 版本需要 `libstdc++` 和 `libgcc`（Alpine：`apk add libstdc++ libgcc`）。
- 升级时把新版本安装到旧版本上即可；Hub 下次连接各台机器时会把它们换成相同的版本，不会关闭任何终端。

## 桌面应用

桌面应用基于 Electron，支持 macOS、Windows 和 Linux；内置的 Hub 在「设置 › 远程访问」中发布之前不开放任何端口，应用也能连接远端 Hub。
内置 Hub 的状态保存在 `~/.veldr/`，与不带 `--instance` 运行的 `veldr` 相同，所以同一台电脑上两者只能运行其一。
没有自动更新：把新版本安装到旧版本上即可。

- **macOS**：把 DMG 里的应用拖入 Applications。
  如果 macOS 提示无法检查该应用是否包含恶意软件，按住 Control 点按应用并选择「打开」（macOS 15 及以后：在“系统设置 → 隐私与安全性”中选择「仍要打开」）。
  要让终端打开桌面、文稿、下载或外置磁盘，请在「设置 › 终端」中授予完全磁盘访问权限；采用临时签名（ad hoc）的版本每次更新后都需要重新授予。
- **Windows**：运行安装程序；SmartScreen 提示时点「更多信息」→「仍要运行」。
  应用只能使用 SSH 机器（没有本机终端），经由 Windows 的 OpenSSH 客户端连接，且无法用密码登录：先用 `ssh -F "$env:USERPROFILE\.veldr\ssh_config" <目标>` 接受每台机器的主机密钥（应用的已知主机与你自己的分开），再把密钥加入 ssh agent（`ssh-add`）。
- **Linux**：`sudo apt install ./veldr-<version>-linux-amd64.deb`；Ubuntu 24.04 及以后请使用 deb 包，因为在那里 Chromium 的沙箱无法在 AppImage 中启动。
  AppImage 需要先 `chmod +x`，并需要 FUSE 2（`libfuse2`，Ubuntu 24.04 上为 `libfuse2t64`）。

在当前系统上自行打包：

```bash
make desktop-app                 # 未打包的应用，位于 dist/desktop/
make desktop-dist                # 当前系统的安装包
make desktop-install             # macOS：.app，并复制到 /Applications
```

路径、签名和隔离开发见[桌面部署说明](docs/deployment.md#desktop-app)。

## 远程访问

Hub 默认不开放任何 TCP 端口，不内置任何 Cloud 地址，也不向浏览器提供网页界面。
管理员在「设置 › 远程访问」中发布 Hub，`veldr serve` 与桌面应用的内置 Hub 方式相同：通过 SSH（Linux 和 macOS 主机）、直连 WSS 端点（手机需要其浏览器信任的证书），或你在 Cloudflare 上自建的 Cloud（[部署说明](docs/deployment.md#self-hosting-cloud--mobile-pwa-on-cloudflare)），后者经 WebRTC 穿透 NAT 连接手机。
无论经由哪种方式，每个会话都用 Noise IK 端到端加密和认证。

设备用一次性配对码或 Cloud 二维码配对，管理员核对两端显示的密钥指纹后批准。
每个用户能做什么由 Hub 数据库中的标签授权决定，从不由命令行参数决定；新数据库默认给所有用户完全权限，手机仅限于需要处理的事项、对话和终端。
`--audit-log` 记录安全相关事件（内置 Hub 记在 `~/.veldr/audit.log`）。
详见 [docs/deployment.md](docs/deployment.md#remote-mode-hublink)、[46 号文档](docs/features/46-remote-mode.md) 和 [SECURITY.md](SECURITY.md)。

## 离线（air-gap）环境

各台机器不需要联网：机器自己下载不了的东西（它的程序、code-server 及其扩展、Claude Code 对话所需的 Agent SDK），由 Hub 经 ssh 送过去，每个下载都会校验摘要。
AI 用量插件从各机器上访问 AI 提供方，因此需要这些机器能联网。
如果 Hub 所在主机也不能联网：

1. 在一台能联网的电脑上运行 `veldr fetch-assets DIR`；
2. 把 `DIR` 拷过去；
3. 用 `--offline --seed-dir DIR` 启动 Hub；
4. 若有机器的平台与 Hub 不同，再用 `--agent-dir` 指向一个放有该版本 `SHA256SUMS` 和这些平台压缩包的目录。

详见 [docs/deployment.md](docs/deployment.md#air-gapped-networks)。

## 文档

- [docs/reference.md](docs/reference.md)：参数、快捷键、环境变量、文件位置
- [docs/deployment.md](docs/deployment.md)：无头 Hub、远程模式、自建 Cloud 与 Mobile PWA、离线安装、远程资源、作为服务运行
- [cloud/README.md](cloud/README.md) 与 [mobile/README.md](mobile/README.md)：Cloud 的变量与密钥、在其他静态主机上部署 Mobile PWA
- [docs/architecture.md](docs/architecture.md)：组件与协议
- [docs/features/](docs/features/README.md)：每个功能一篇设计文档，包括考虑过的方案与取舍
- [SECURITY.md](SECURITY.md)：威胁模型与漏洞报告

## 开发

```bash
make dev-desktop   # 源码模式桌面应用（前端热更新，dev Hub 自动重启）
make dev-hub       # 以 --instance dev 运行编译后的无头 Hub
make check test    # 提交 PR 之前运行
```

见 [CONTRIBUTING.md](CONTRIBUTING.md)；
编码智能体请先读 [AGENTS.md](AGENTS.md)。

## 参与贡献

欢迎用中文或英文提 issue 和 PR，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和[行为准则](CODE_OF_CONDUCT.md)。

## 许可证

[MIT](LICENSE)。
第三方许可证：Hub 程序的 Bun 运行时和 npm 依赖见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)，前端打包的依赖（包括 Ghostty 的终端库（MIT）、KaTeX 和 JetBrains Mono 字体）见桌面应用提供的 `/licenses.md`。
Hub 程序内嵌供各机器使用的 [herdr-core](https://github.com/herdrdev/herdr-core)（Apache-2.0），其许可证及依赖声明在发布包的 `licenses/herdr-core/` 中。
机器端带有 herdr 的智能体识别规则（Apache-2.0，见 [licenses/herdr-detect/](licenses/herdr-detect/)）。
Hub 程序还内嵌供 Linux 机器使用的视频编码器（FFmpeg，LGPL-2.1，以及 libvpx、libva 和 libdrm；见 [licenses/encoder/](licenses/encoder/)）。
code-server 和 Git Graph 使用各自的许可证，在运行时下载。
Git Graph 明确限制衍生作品分发，对原版的一般再分发授权不明确，因此不纳入公开发布包。
