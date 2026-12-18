# Puresoft Chat（Orca 插件）

在 Orca 侧边栏直接使用 **Puresoft Chat**：采用无头像、无气泡的原生文档流排版，支持 5 分钟分组合并折叠、附件缩略方格与原图切换、大图缩放平移与视频预览、实时单聊与群聊、通讯录管理、群 `@` 提及、多图草稿与剪贴板贴图、常用 Emoji 与个人表情包、每会话 50 条本地持久化缓存、GFM Markdown 表格与排版渲染、可折叠会话列表，并自动跟随 Orca 主题色。零 npm 运行时依赖，安装即用。

- 插件 ID：`puresoft-chat`
- 当前版本：`1.5.0`
- 最低 Orca 版本：`>=1.4.291`

## 一行安装与升级

安装插件：

```sh
orca plugin install YoungTreeTree/orca-puresoft-chat
```

后续升级到最新版本：

```sh
orca plugin update
```

也可指定插件名更新：`orca plugin update YoungTreeTree.puresoft-chat`。

## Personal Key 登录

本插件**仅支持 Personal Key（`psc_...`）登录**，不提供账号密码或邮箱登录：

1. 在 Puresoft Chat 客户端进入「设置 → 账号安全」，生成并复制个人 Personal Key（格式示例：`psc_XXXX-XXXX-XXXX-XXXX-XXXX`）。
2. 在 Orca 侧边栏打开「Puresoft 聊天」，粘贴 Personal Key 并点击「登录」。
3. Worker 会将当前服务器地址与会话令牌加密保存在系统钥匙串（`userSession`）中；Personal Key 本身不会写入本地存储或日志。
4. 退出登录会立即断开连接、清除本地会话并丢弃内存中的未发送草稿。

## 修改服务器地址（`serverUrl`）

插件仅提供一项配置 `serverUrl`：

- **默认地址**：`https://kr.puresoft.dpdns.org/chat`
- **自建服务器**：在 Orca 插件设置中将 `serverUrl` 修改为你自己的服务器完整地址（请保留部署子路径，例如 `https://your-server.example.com/chat`）。远程服务器必须使用 HTTPS。
- **本地开发调试**：可使用本机 HTTP 地址（如 `http://127.0.0.1:8820`）。
- **令牌隔离**：切换 `serverUrl` 时，插件会主动退出当前连接，不会将旧服务器的会话令牌发送到新服务器地址。

## 主要功能

- **原生文档流与消息折叠**：采用无头像、无气泡的文档流布局（正文 `14px/1.68` 对齐 Orca 字体），自己的消息以纯文本靠右展示；同一发送者当天相邻 5 分钟内的连续消息自动合并为一组，点击组头与 `›`/`⌄` 箭头即可收起或展开该组消息，组尾按最后一条消息显示已读状态。悬停或聚焦单条消息可快速回复、复制（保留 Markdown 原文或附件文件名）或撤回。
- **实时聊天与群协作**：支持通讯录搜索与好友申请、发起单聊、新建群聊、邀请好友或自己启用的 Bot 入群；群聊中输入 `@` 可使用方向键与 Enter/Tab 快速提及成员。
- **附件方格、原图切换与大图缩放**：聊天中的图片、表情与视频默认以紧凑文件缩略方格展示，点击输入栏「附件缩略 / 显示原图」可一键切换并记住偏好；点击图片方格可全屏预览，支持滚轮/双指缩放（100%–400%）、拖拽平移、双击切换缩放与快捷键控制，点击视频方格可在面板内播放或外部打开。发送图片支持选图、拖拽和剪贴板粘贴，先暂存在草稿栏（单条最多 9 张、单张上限 15 MiB），支持配文（最多 4000 字）与引用合并发送，失败时保留草稿便于重试。
- **本地消息缓存与快速恢复**：按当前服务器地址与登录账号隔离持久化保存会话列表、上次打开的会话及每会话最近 50 条消息；重开面板立即秒开本地缓存，再增量补拉新消息并核对离线编辑与撤回状态，向上滚动可继续加载更早历史。退出登录、会话失效或切换服务器时自动清除对应缓存。
- **Emoji 与个人表情包**：支持常用 Emoji 快捷插入，以及个人表情包批量导入、macOS 剪贴板粘贴导入、悬停聊天图片一键收藏和管理删除（支持 PNG / GIF / WebP / JPEG，单张上限 5 MiB，上限 300 个）。
- **Markdown 排版**：内置零依赖纯 DOM GFM Markdown 渲染器，支持表格、标题、引用、列表、行内代码、代码块与安全 HTTPS 链接校验，自动防御原始 HTML 与危险协议注入。
- **自适应布局与主题**：宽面板（>=560px）支持一键折叠/展开会话列表并保留未读红点提示，窄面板自动切换单列视图；配色、字体与圆角全面跟随 Orca `--orca-*` 主题变量。

## 更新日志

### v1.5.0

- **输入法焦点自动重同步**：新增 `chat-ime-resync` 机制，在从 Orca 宿主切回 `<webview>` 插件输入框时自动完成一次无闪烁失焦/重聚焦重同步，修复 Electron `<webview>` 切回后的输入法（IME）失步问题，同时保留选区与输入状态。
- **实时资料与好友备注同步**：接入 `user.updated` 与 `friend.updated` 实时事件及新消息发送者回填，昵称或好友备注变更后即时更新会话标题、成员列表、消息预览、当前消息流与本地缓存，无需刷新面板。

## 运行模式与权限说明

插件以 `trusted-worker` 模式运行（使用 Orca 主机自带 Node 运行时与原生 WebSocket），面板配置为 `whenHidden: "keep"` 以保持隐藏时的会话连接。启用前可使用 `orca plugin inspect` 检查权限声明与目录哈希，并仅连接可信服务器。

| 权限 | 用途 |
| --- | --- |
| `storage:own` | 保存会话列表折叠和图片显示偏好、基本账号信息、会话列表与每会话最近 50 条消息缓存（登出或切服时清除） |
| `secrets:own` | 通过系统钥匙串加密保存个人会话令牌 |
| `settings:own` | 读取 `serverUrl` 设置并响应地址变更 |
| `workspace:read` | 仅在点击输入区「插入分支」按钮时读取当前工作区名称与分支 |

> HTML 面板仅加载本地脚本和样式，所有 API、WebSocket 与媒体传输均由 Worker 代理完成；面板只接收经过校验的 data URL 或按需分片传输的临时视频 Blob URL（关闭预览后立即释放），不直接接触远程签名 URL 或会话令牌。macOS 下剪贴板图片兜底读取通过系统自带 `osascript` 与 AppKit 完成，仅暂存于 Worker 内存。

## 本地开发与验证

```sh
orca plugin types . --json
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```

公开版使用独立插件 ID `puresoft-chat`，与历史本地开发版本互不冲突，且不包含任何桥接守护进程或旧版 Bot 桥接代码。

## License

[MIT](./LICENSE)
