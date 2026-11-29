# 飞牛音乐桌面客户端（fnmusic-desktop）

> 一个基于 Electron 的飞牛 NAS「飞牛音乐」PC 客户端。直接调用飞牛音乐 Web API，提供与 Web 端一致的浏览体验，并额外支持桌面歌词、全局快捷键与系统托盘。

## ✨ 功能特性

- **完整曲库浏览**：首页、音乐库、收藏、最近播放、专辑、歌手、风格、文件夹、歌单、共享音乐库
- **全局搜索**：顶部单一搜索框，支持歌曲 / 专辑 / 艺术家 / 歌单分类搜索，进入搜索页时搜索框自动形变适配
- **播放体验**：底部玻璃胶囊播放栏、独立播放页、队列管理、单曲循环 / 列表循环 / 随机播放、上一首 / 下一首
- **桌面歌词**：独立无边框歌词窗口，支持逐行 LRC 与增强型逐字歌词；当前句按左上 / 右下错位交替（KTV 风格），歌名仅开头显示；可拖动、锁定、隐藏
- **歌单管理**：新建歌单、添加 / 移除歌曲、删除歌单；自建歌单固定显示在左侧一级菜单
- **沉浸式界面**：无系统标题栏，自绘右上角窗口按钮，顶部空白区域可拖动窗口，侧栏可折叠
- **灵活连接**：服务器地址支持 IPv4、IPv6（含 `[::1]:5667` 与裸 `::1`）、域名，以及显式 `http://` / `https://` 前缀；自签证书自动兼容
- **本地安全**：账号密码可选记忆，Token 与配置仅存本地（electron-store）；媒体流与封面经主进程本地代理转发

## 🛠 技术栈

| 层 | 技术 |
| --- | --- |
| 桌面框架 | Electron 30 |
| 渲染层 | 原生 HTML / CSS / JavaScript（无前端框架） |
| 主进程 | Node.js（`node:crypto`、`electron-store`） |
| 打包 | electron-builder（NSIS，Windows x64） |
| API 鉴权 | 逆向飞牛 Web 端 `authx` 逐请求签名（MD5）+ 密码 SHA-256 |

## 📁 目录结构

```
fnmusic-client/
├── src/
│   ├── main/           # 主进程：API 客户端、IPC、窗口/托盘/媒体键、本地代理
│   │   ├── api.js      # 飞牛音乐 API 封装 + authx 签名
│   │   ├── index.js    # 应用入口、BrowserWindow、IPC、cover/stream 代理
│   │   └── preload.js  # 安全桥接层
│   ├── renderer/       # 渲染层：登录页、主界面、播放页、样式与逻辑
│   │   ├── index.html
│   │   ├── style.css
│   │   └── app.js
│   └── lyric/          # 桌面歌词窗口
│       ├── lyric.html
│       └── lyric.js
├── assets/             # 应用图标（ico/png/tray）
├── tools/              # 开发期验证脚本与截图（含本地调试信息，已加入 .gitignore）
├── package.json
└── README.md
```

## 🚀 快速开始

### 环境要求

- Node.js 22+（建议）
- npm
- 一台开启「飞牛音乐」服务的飞牛 NAS

### 本地运行

```bash
# 安装依赖（Electron 较大，建议配置国内镜像）
npm install

# 启动客户端
npm start
```

> Windows 上若从 WorkBuddy 等注入了 `ELECTRON_RUN_AS_NODE=1` 的环境启动，需先清除该变量，否则 Electron 会退化为 Node 运行：
> ```bash
> env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe --remote-debugging-port=9223 .
> ```

### 打包

```bash
npm run dist       # 生成 dist/飞牛音乐-1.0.0-x64-setup.exe
npm run dist:dir   # 仅生成免安装目录
```

## 🔑 登录说明

首次启动填写三项：

| 字段 | 示例 | 说明 |
| --- | --- | --- |
| 服务器地址 | `192.168.1.10:5667` | 支持 IPv4 / IPv6 / 域名，可带 `http://` 或 `https://` 前缀；缺省端口按协议推断 |
| 用户名 | — | 飞牛 NAS 账号 |
| 密码 | — | 飞牛 NAS 密码，客户端会先做 SHA-256 再提交（与 Web 端一致） |

自签 HTTPS 证书会被自动兼容（主进程已放宽证书校验），仅建议在**可信的局域网环境**中使用。

## 🔌 工作原理

1. **鉴权**：密码经 SHA-256 后 POST 到 `/music/api/v1/user/password-login` 换取 Token。
2. **签名**：每个请求用飞牛 Web 前端公开的固定盐 `SIGN_SECRET` 参与 MD5 签名，生成 `authx`（`nonce` / `timestamp` / `sign`）。该盐为飞牛 Web 端公开常量，非用户隐私，客户端调用 API 所必需。
3. **代理**：封面与音频流通过主进程本地 HTTP 代理转发，避免渲染层直连 NAS 的跨域与证书问题。
4. **歌词**：解析 LRC（含增强型逐字标签 `chars`），通过 IPC 把播放进度同步到独立歌词窗口。

## ⚠️ 免责声明

- 本项目为**个人学习与局域网自用**目的开发，与飞牛（FnOS）官方无任何关联，未获官方授权或背书。
- 项目通过逆向飞牛音乐 Web 前端实现 API 调用，飞牛官方如变更接口或鉴权机制，可能导致客户端失效，作者不保证持续可用。
- 请勿用于任何商业用途或违反服务条款的场景；使用本项目产生的任何风险由使用者自行承担。
- 代码中包含的 `SIGN_SECRET` 来自飞牛 Web 前端公开资源，仅用于在自有 NAS 上正常调用 API。

## 📄 License

[MIT](LICENSE) © WorkBuddy
