# 自定义 LuCI Argon 界面架构与无痛升级指南

本文档说明 `v2-custom` 分支中自定义界面的解耦结构，以及在官方仓库发布新版本时如何**零覆盖、低冲突**地同步官方新功能。

## 1. 解耦架构（为什么以后升级不会丢界面）

官方默认把后端 API 和前端 HTML/CSS/JS 全部内联在 `hub/admin-console.mjs` 中。为避免合并冲突覆盖前端，本分支已将自定义界面与监控统计完全抽离到独立的 `hub/custom-ui/` 目录（该目录不在官方仓库中，合并时永远零冲突）：

| 文件路径 | 职责 | 上游合并冲突风险 |
| --- | --- | --- |
| `hub/custom-ui/console.html` | 完整的 LuCI Argon Console 前端页面（HTML + CSS + JS） | **零冲突**（独立文件） |
| `hub/custom-ui/custom-console-hook.mjs` | 动态读取 `console.html`（支持热刷新）并承接自定义 API（如 `/api/overview`） | **零冲突**（独立文件） |
| `hub/custom-ui/runtime-tracker.mjs` | 实时连接数、活跃客户端、总请求数与鉴权拦截统计 | **零冲突**（独立文件） |
| `hub/custom-ui/oauth-pages.mjs` | OAuth 2.1 授权批准/拒绝后的浅色跳转过渡页 | **零冲突**（独立文件） |
| `tests/custom-ui-parity.test.mjs` | **上游新功能对齐检测**：自动扫描官方新增的 `/api/*` 和 `data-action` | **零冲突**（独立文件） |

对官方文件的修改已压缩到极简钩子（每个文件仅几行）：
- `hub/admin-console.mjs`：保留官方原版 `renderConsoleHtml` 作为 fallback，仅在 `GET /` 优先加载 `loadCustomConsoleHtml(csrfToken)`，并在 `/api/*` 入口挂载 `handleCustomAdminRoutes(...)`。
- `hub/server.mjs`：通过 `createRuntimeTracker()` 记录请求生命周期，并把 `getRuntimeOverview` 传给 `startAdminConsole`。
- `hub/oauth2.mjs`：回调跳转时调用 `sendCustomOAuthRedirect(...)`。

---

## 2. 官方发新版时的标准升级流程（4 步）

当前仓库已配置好远程：
- `origin`：你的 Fork 仓库（默认分支 `v2-custom`）
- `upstream`：官方上游仓库（`https://github.com/441777523/gemini-local-master-hub.git`）

**切勿直接下载官方压缩包覆盖文件**，每次升级只需执行：

### 第 1 步：拉取官方最新标签与代码
```powershell
cd D:\agent\google\gemini-local-master-hub
git fetch upstream --tags
```

### 第 2 步：合并目标版本（例如 `v2.1.0`）
```powershell
git merge v2.1.0
```
- `hub/custom-ui/` 下的所有文件完全不受影响。
- 如果 `hub/admin-console.mjs`、`hub/server.mjs` 或 `hub/oauth2.mjs` 出现极少数钩子行冲突，保留钩子调用行并接受上游的新代码即可。

### 第 3 步：运行测试 & 自动检测官方新增功能
```powershell
cd D:\agent\google\gemini-local-master-hub\hub
npm test
```
这里会自动运行 `tests/custom-ui-parity.test.mjs`：
- **如果全部通过**：说明官方没有新增未接入的控制台 API 或按钮，可以直接进入第 4 步。
- **如果 `custom-ui parity` 报错**：终端会直接列出上游新增的 `/api/xxx` 接口名或 `data-action` 名称。此时只需对照 `git diff v2.0.6..v2.1.0 -- hub/admin-console.mjs` 把新卡片加进 `hub/custom-ui/console.html` 对应的侧边栏分组即可（如果某个接口故意不需要，可将其加入 `tests/custom-ui-parity.test.mjs` 顶部的 `IGNORED_UPSTREAM_APIS`）。

### 第 4 步：提交推送并重启守护进程
```powershell
cd D:\agent\google\gemini-local-master-hub
git push origin v2-custom
```
最后在系统托盘菜单中重启 Hub 守护进程，刷新浏览器控制台页面即可生效。

---

## 3. 日常开发与调试小技巧

- **改界面免重启（热刷新）**：修改 `hub/custom-ui/console.html` 后，无需重启 Hub 守护进程，直接按 `F5` 刷新浏览器即可看到最新效果。
- **临时切回官方默认界面对比**：启动时设置环境变量 `GEMINI_HUB_USE_OFFICIAL_UI=1`，控制台会自动回退到官方原版界面，方便对照官方新版新增了哪些控件或排版。
