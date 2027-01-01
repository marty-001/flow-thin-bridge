# Changelog · 多平台 极薄桥接插件（Flow Thin Bridge）

本文件记录 `flow-thin-bridge` 仓库的正式发布版本变更日志。

---

## [v1.2.74] - 2027-01-01

### 名称与文档
- 插件正式更名为 **「多平台 极薄桥接插件」**（`manifest.json` 的 `name` 与 `action.default_title`，以及 `README.md`）。
- 新增本 `CHANGELOG.md` 更新日志。

### 安全加固
- **`gemini_bridge.js`（SEC-27-01）**：
  - 新增 `isAllowedGoogleMediaUrl()` 与 `isFetchableVideoUrl()`，`collectVideoUrls()` 仅收集 `blob:` 或合法 Google 媒体域名链接（并补充 `a[href*='flow-content.google']`）。
  - `tryFetchMp4Base64()` 增加入口 URL 白名单、跳转后 `resp.url` 二次域名校验、`content-type` 严格白名单（仅放行空、`video/*`、`application/octet-stream`），以及 `MAX_GEMINI_VIDEO_BYTES = 100 MiB`（`content-length` 与 `buf.byteLength` 双重上限），保留 MP4 `ftyp` 魔数校验。
  - `scanDomForCompletion()` 中 `safeUrl` 改为 `isAllowedGoogleMediaUrl(newUrl) ? newUrl : ""`。
- **`background.js` & `content.js`（SEC-27-02）**：
  - 统一收紧 `isAllowedGoogleMediaUrl()`，拒绝包含 `username`/`password` 凭据段及非 `443` 自定义端口的 URL。
- **`gemini_bridge.js`（SEC-27-03）**：
  - 新增 `sanitizeFileName()`，在 `b64ToFile()` 中剥离路径分隔符、控制字符、`<>:"|?*` 与连续 `..`，限制最大长度 120 字符。

---

## [v1.2.73] - 2027-01-01

### 新功能
- **新增 Gemini Agent 接入**：
  - `manifest.json` 新增 `https://gemini.google.com/agent*` 权限与脚本匹配，注入主世界桥接脚本 `gemini_bridge.js`。
  - `gemini_bridge.js` 支持零抢焦挂载参考图（`<input type="file">` DataTransfer 优先 + `ClipboardEvent` 粘贴兜底）、自动填入提示词与提交、轮询捕获新 `<video>` / 下载链接、MP4 `ftyp` 文件头与体积校验、拒审文案识别与 180s 超时上报。
  - `content.js` 节点 ID 升级为 `thin_v1273_*`，通过 `IS_GEMINI_AGENT` / `IS_ALT_SITE` / `SITE_TAG` 统一兼容 Google Vids 与 Gemini Agent 单槽位并发、心跳与胶囊状态显示。
- **零积分生图辅助（`page_bridge.js`）**：
  - 新增隔离命名空间 `window.__flowThinImageGen`（支持 Nano Banana 3 / 2.1 / 2 Lite 卡片采集、新图 ID 快照比对与 `=s0` / `=s2048` 高清链接候选生成），不影响现有视频提交流程。

### 安全与稳定性
- **`background.js`**：`isAllowedGoogleMediaUrl()` 新增 `googleapis.com` 与 `flow-content.google` 媒体域名放行；`isAllowedSender()` 新增 `gemini.google.com/agent*` 来源校验。
- **`page_bridge.js`**：异常活动 / 限流 / 临时不可用风控提示检测扩展至更多繁体中文、西语与英文文案。

---

## [v1.2.72] - 2026-12-28

### 安全与功能
- 同步最新扩展本体并加固参考图拉取（MIME + 文件魔数校验）、`THIN_REPORT` 白名单纵深防御与 `video_url` SSRF 防护、Vids 视频抓取响应类型与大小限制。
- 加固示例后端 `examples/minimal_server.py`：`Host` 头校验（防 DNS Rebinding）、下载移出全局锁与唯一临时文件、状态机保护、节点自动回收及 URL / 去重 / Base64 校验。

---

## [v1.2.48] - 2026-12-12

- 安全加固版：加固示例后端重定向 SSRF 校验、读取上限与异常 JSON 处理。

---

## [v1.2.47] - 2026-12-12

- 初始公开发布版本：Flow 极薄桥接插件。
