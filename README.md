<div align="center">
  <img src="icons/icon128.png" alt="Flow 极薄桥接插件" width="108" height="108" />
  <h1>Flow 极薄桥接插件（Flow Thin Bridge）</h1>
  <p><b>面向 Google Flow 与 Google Vids 的轻量级批量自动化桥接插件</b></p>
  <p>
    <img src="https://img.shields.io/badge/Version-v1.2.48-0ea5e9?style=flat-square" alt="version" />
    <img src="https://img.shields.io/badge/Manifest-V3-10b981?style=flat-square" alt="MV3" />
    <img src="https://img.shields.io/badge/Browser-Chrome%20%7C%20Brave%20%7C%20Edge-6366f1?style=flat-square" alt="browser" />
    <img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="license" />
  </p>
</div>

---

## 一、项目简介

**Flow 极薄桥接插件（v1.2.48）**是一款面向 **Google Flow** 与 **Google Vids** 的轻量级批量自动化桥接插件，可无缝搭配 **反重力（Antigravity）、Codex、Claude Code、Cursor** 等各类支持本地脚本运行的 AI 工具及本地调度端使用。

插件采用**「调度与执行分离」**架构：任务编排、提示词撰写、时长计算、质检重跑与成片剪辑由 AI 工具或本地调度端统一管理；插件本身轻巧精简、不缓存任务进度（网页刷新或重开均不丢单），仅在浏览器后台自动领单并在当前登录态内静默执行，全程不抢占前台焦点、大幅节省 AI 额度。

```mermaid
flowchart LR
    A["AI 工具 / 本地调度端\n(反重力 · Codex · Claude Code · 自建脚本)"] -->|"写队列 · 算秒数 · 质检合片"| B["本地轻量后台\nhttp://127.0.0.1:8788"]
    B -->|"GET /api/thin/next-job\n派单 · 传参考图"| C["Flow 极薄桥接插件\n(可多开浏览器分身并行)"]
    C -->|"静默传图 · 动态节流提交\n自动切换模型/画幅/秒数"| D["Google Flow / Google Vids"]
    D -->|"出片直链 / 登录态直传\n实时刷新剩余积分/秒数"| C
    C -->|"POST /api/thin/report\n自动回传命名存盘"| B
```

---

## 二、核心功能

1. **自动下载收割与规范命名**
   - 视频生成完成后自动回传至本地指定目录并按分镜号命名，不弹出“另存为”窗口，不占用日常浏览器下载列表；
   - **漏片自动找回补存**：中途网页卡顿、断线或刷新导致漏收时，页面恢复后会自动比对提示词找回已出片视频补存归位。
2. **静默传图与防串图保护**
   - 自动将本地参考图静默上传至项目（拦截系统选文件弹窗，不打断正常办公）；
   - 自动记住当前项目已传图片避免重复上传，每次提交前自动清空上一条的旧图与旧词，彻底防串图。
3. **动态节奏提交（智能防风控）**
   - 实时监测页面并发任务数（Flow 最多同时运行 2 个，Vids 运行 1 个），满位自动等待、空位自动补单；
   - 提交后按随机拟人间隔冷却（页面全空闲时自动提速缩短等待）；页面提示“使用人数过多 / 限流”时自动退避冷却。
4. **Flow + Vids 双平台通吃 & 自动切换秒数**
   - **Google Flow**：自动切换模型、单图/首尾帧、横竖屏与目标时长档位（`4 / 6 / 8 / 10 / 12 秒`）；
   - **Google Vids**：自动将生成时长精确设为 `3~15 秒` 内的指定目标秒数，并自动读取页面**剩余可用秒数**回传给后台。
   > 分工说明：“每镜分配几秒”由本地调度端或 AI 工具根据文案语速计算并写入 `seconds` 字段；插件负责准确将网页切换至该秒数。
5. **实时积分更新与多号自动接力**
   - 提交后与出片后自动强制刷新 Flow 剩余积分（含异步延迟二次补测）并实时同步；
   - 支持在多个浏览器分身（Profile）同时安装并行跑片；单个账号积分不足或被限流自动暂停，任务无缝转由其他可用账号继续执行。
6. **后台防休眠保活 & 便捷管理**
   - 内置多层防休眠保活机制，窗口置于后台不易断连；绝不弹窗、绝不抢占前台鼠标键盘焦点；
   - 支持本地后台一键清空项目旧卡片、一键全网静默热重载插件、整批完成后自动关闭闲置标签页；
   - 页面右下角常驻极简状态胶囊，实时展示运行状态与剩余积分（或 Vids 剩余秒数），**点击胶囊可随时手动暂停或恢复接单**。

---

## 三、4 步快速上手

### 第 1 步：下载并加载插件到浏览器
1. 点击仓库右上角 **`Code → Download ZIP`** 下载并解压到固定目录（或 `git clone` 到本地；**加载后请勿删除或移动该文件夹**）；
2. 打开 Brave / Chrome / Edge，地址栏输入 `brave://extensions`（Chrome 为 `chrome://extensions`）；
3. 开启右上角 **「开发者模式」** → 点击左上角 **「加载已解压的扩展程序」** → **直接选中本仓库根目录**；
4. 工具栏出现「胶片薄蝶 × 播放心」图标即安装成功。
   > 多账号并行时，在每个需要跑片的浏览器分身（Profile）中加载同一个文件夹即可。

### 第 2 步：启动本地小后台（免安装，电脑有 Python 即可）
本仓库自带一份零第三方依赖的示例后台 [`examples/minimal_server.py`](examples/minimal_server.py)，直接运行即可体验：

```bash
python examples/minimal_server.py --jobs examples/sample_jobs.json --out-dir ./outputs
```

> 如果你有自己的控制台，或者打算让 **反重力 / Codex / Claude Code** 帮你按业务定制后台，直接跳到第四节即可。

### 第 3 步：打开目标网页确认接入
1. 在已装插件的浏览器窗口中登录 Google 账号，打开 **Google Flow 的具体项目页**（网址含 `/project/`）或 **Google Vids 编辑页**；
2. 页面右下角出现 **「🟢 极薄桥接: 待命 · 🔋 XX分」**（Vids 显示剩余秒数）即接入成功：
   - **🔴 控制台未连接**：请先启动本地 `127.0.0.1:8788` 后台；
   - **🟡 请进入 Flow 项目页再接单**：当前停留在首页，点进任意项目即可。

### 第 4 步：批量跑片与日常操作
- 放行队列后，插件会自动领单、传图、按节奏提交并把成片保存到 `--out-dir`；
- 多开浏览器分身可自动并行接力提速；
- 临时需要手动操作网页时，点击页面右下角小胶囊即可随时切换 **暂停 / 恢复**。

---

## 四、配合反重力 / Codex / Claude Code 使用

插件完全开放且不绑定任何特定 AI 平台。没有现成后台时，直接把本仓库的 `README.md` 交给你的 **反重力（Antigravity）、Codex、Claude Code 或 Cursor**，发下面这句话即可半分钟搭出专属本地调度后台：

> 请阅读本仓库 `README.md` 第五节的 4 个接口协议（可参考 `examples/minimal_server.py`），用 Python 标准库帮我写一个监听 `http://127.0.0.1:8788` 的轻量本地调度服务，读取我的分镜队列并驱动 `Flow 极薄桥接插件` 自动批量生成、校验落盘视频，并加入单镜试跑与防重提保护。

---

## 五、本地后台极简接口协议（`http://127.0.0.1:8788`）

插件通过以下 **4 个本机 HTTP JSON 接口** 与本地后台通信：

### 1. 领单与心跳：`GET /api/thin/next-job`
- **插件上报查询参数**：`worker_id`、`account`、`ext_version`、`credits`、`credits_text`、`quota_exhausted`（`1` 表示耗尽）
- **无任务返回**：`{"ok": true, "has_job": false}`
- **有任务返回**：
  ```json
  {
    "ok": true,
    "has_job": true,
    "job": {
      "job_id": "shot_01",
      "clip_name": "P001-01",
      "prompt": "视频生成提示词",
      "mode": "VIDEO_FRAMES",
      "model": "veo_3_1_lite_low_priority",
      "seconds": 8,
      "aspect_ratio": "9:16",
      "ref_image_name": "ref_01.jpg",
      "ref_image_path": "D:/path/to/ref_01.jpg",
      "ref_image_b64": "",
      "ref_image_mime": "image/jpeg",
      "end_image_name": "",
      "end_image_b64": "",
      "end_image_mime": ""
    }
  }
  ```
- **可选顶层远程控制指令**：
  - `clear_media_token`：静默清空当前 Flow 项目旧卡片；
  - `probe_credits_token`：立即强制重测账号剩余积分；
  - `reload_ext_token`：静默热重载插件并刷新标签页；
  - `close_tab: true`：整批跑完后关闭闲置标签页；
  - `paused: true, paused_reason: "..."`：暂停当前窗口领单。

### 2. 拉取本地参考图：`GET /api/media?path=<URL编码后的本地图片路径>`
当 `job.ref_image_path` 非空且未内嵌 `ref_image_b64` 时，插件会请求此接口读取本地图片字节并自动静默上传。

### 3. 回报进度与视频回传：`POST /api/thin/report`
- **插件上报字段**：`job_id`、`worker_id`、`status`（`submitted` / `completed` / `failed` / `credits_update` / `clear_done` / `upload_done`）、`video_url`、`video_b64`（可选，浏览器直传 MP4 base64）、`tile_uuid`、`error`、`credits`、`credits_text`、`quota_exhausted`。
- 后台收到 `completed` 后，优先解码保存 `video_b64`（建议校验合法 MP4 文件头 `ftyp`）或下载 `video_url` 至本地目录，并返回 `{"ok": true}`。

### 4. 查询已提交任务（漏片自动找回补存）：`GET /api/thin/status`
返回当前 `workers` 与 `items`（含 `status == "submitted"` 任务的 `job_id`、`clip_name`、`prompt`、`worker_id`），供插件按提示词比对自动补收漏掉的视频。

---

## 六、开源协议

本项目基于 [MIT License](LICENSE) 开源。
