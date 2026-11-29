# Trianon 手机信箱

用手机浏览器给电脑上的命令行助手发消息、接收回复、处理权限请求。电脑需要安装 Node.js（建议使用当前 LTS）和至少一个已配置的助手。先在电脑终端确认该助手能正常使用。

## 在 Windows 上打开

1. 将整个 `mobile` 文件夹放在电脑上，双击 `start.cmd`。
2. 手机与电脑已连接同一 Tailscale 网络时，按回车即可选择 Tailscale。在可信的同一 Wi-Fi 上可以选 **2**，仅在电脑上使用选 **3**。
3. 在对应设备的浏览器打开终端里 `Pair:` 后面的完整链接，保留 `#key=…` 部分。已打开信箱首页时，也可以把链接粘贴进配对框。这个链接可以操作本机助手，请只交给你自己的设备。
4. 选一个已安装的助手，写下第一封信。手机可以稍后重连；电脑需要保持唤醒、联网，并保留这个启动窗口。按 **Ctrl+C** 结束服务。

Tailscale 方式只监听电脑的 Tailscale IPv4 地址，手机可以用蜂窝网络，通过同一 tailnet 访问。地址显示为 HTTP，设备之间由 Tailscale 加密。Wi-Fi 方式监听活动物理无线网卡上的私有 IPv4 地址，使用普通 HTTP，适合自己信任的局域网。[Tailscale 连接与加密说明](https://tailscale.com/docs/reference/connection-types)

## 工作目录和会话

启动器默认使用 Windows「文档」里的 `Trianon\Workspace`，第一次运行会创建它。助手从所选工作目录开始工作。对话记录按工作目录分开，默认位于 `%LOCALAPPDATA%\Trianon\mobile-history`。关掉电脑端服务会结束本次启动的助手进程。下次启动后可以查阅归档记录，继续工作时新建一封信。默认每次启动生成新的配对密钥。

以下命令在 `mobile` 目录下的 PowerShell 中运行。第二条示例中的路径需要替换为已有的项目目录。

```powershell
.\start.ps1 -Network tailscale
.\start.ps1 -Network wifi -Workspace "D:\我的项目" -Port 4318
.\start.ps1 -Network local -DataDir "D:\Trianon 聊天记录"
```

直接执行 `start.ps1` 默认仅监听 `127.0.0.1:4317`。已有私有 HTTPS 反向代理指向本机回环端口时，可以加 `-Origin https://你的私有域名` 指定浏览器使用的源。启动器只选择监听地址，沿用现有网络和防火墙设置。

## 助手

| 助手 | 手机信箱如何连接 |
| --- | --- |
| Antigravity | 启动 `agy acp`，使用已有 Google 登录或本机 CLI 支持的凭据。 |
| Kimi Code | 启动 `kimi acp`，使用 Kimi 已有的账号与模型配置。 |
| OpenCode | 启动 `opencode acp`。写第一封信时可以保留 CLI 默认模型，或从该工作目录的 `opencode models` 列表中选择。所选模型仅用于这次对话，模型可用性取决于提供商和本机账号。 |
| Codex | 通过本机 `codex app-server` 建立新的工作区对话。 |
| Claude Code | 通过本机 Claude Code 的双向 JSON 流建立新的对话。 |

在信箱中新建的对话由本次手机服务管理。已有终端对话可使用各家的官方接续功能。在 Antigravity 或 Claude Code 终端输入 `/remote-control`，Kimi Code 输入 `/rc` 后使用终端显示的设备链接或二维码。已配对的 Codex 主机可在 ChatGPT 移动应用的 Codex／Remote 入口打开。[Antigravity 说明](https://antigravity.google/docs/remote-control) · [Claude Code 说明](https://code.claude.com/docs/en/remote-control) · [Kimi Code 说明](https://moonshotai.github.io/kimi-code/en/guides/web.html) · [Codex 移动说明](https://learn.chatgpt.com/docs/mobile)

在手机上点 **助手 → 已有远控会话 → 添加**，可以给现有的 Antigravity、Claude Code 或 Kimi Code 会话起名，保存它生成的官方 HTTPS 链接。以后点名称会打开对应厂商的页面，沿用该厂商的登录与权限。链接和信件都保存在运行服务的电脑上。

当 Windows 已启用本机回环 HTTP 系统代理、且终端没有显式设置代理环境变量时，信匣让 Antigravity 和 Codex 沿用这个代理。Codex 的 ChatGPT 账号如果没有列出桌面端配置的模型，信匣会使用该账号模型列表中的默认项，并在对话中显示模型名。这两个选择都只作用于信匣启动的进程。

## 打不开时

- **手机无法连接**　Tailscale 模式下，确认两台设备都在线且策略允许访问该端口。Wi-Fi 模式下，检查是否连着同一网络、是否启用了访客隔离，以及 Windows 是否允许该端口入站。
- **端口被占用**　回到已打开的启动窗口复制配对链接，或使用 `-Port 4318` 另选端口。
- **助手显示未安装**　在新的 PowerShell 窗口里确认相应命令可用，再重新启动信箱。提示登录时，在电脑上完成该助手的登录。
