# AGENTS.md — 阿尔比恩桌宠（albion-desktop-pet）

给在本仓库工作的 AI 编码代理 / 开发者的操作指南。修改前先读本文件与 `README.md`。

## 项目一句话

Windows 桌面 Live2D 宠物：Electron 透明置顶无边框窗口 + 内置本地静态服务（`127.0.0.1:18761`）+ PIXI + Cubism 4 渲染。
模型与互动资源来自 ArtHub 碧蓝航线查看器（`azurlane-interaction`），支持多角色按需下载、热切换、点击/长按/拖动互动、原版语音与台词。

## 常用命令

```bash
npm start        # 开发运行（经 start.cjs 清除 ELECTRON_RUN_AS_NODE 后拉起 Electron）
npm run dist     # 打包 Windows NSIS 安装包 → dist/阿尔比恩桌宠 Setup 1.0.0.exe
node --check pet.mjs   # 改完渲染层后必做的语法检查（只校验语法）
```

- 启动器/命令若因 `ELECTRON_RUN_AS_NODE` 异常，用 `env -u ELECTRON_RUN_AS_NODE npm start`（Git Bash）或直接跑 `./dist/win-unpacked/阿尔比恩桌宠.exe`。
- `npm start` 与打包版共用单实例锁：启动新实例前先关掉旧实例（后台任务的 exit code 1 常是旧实例被主动关闭，不是故障）。
- 打包版是 asar 只读，**改完源码必须 `npm run dist` 才进安装包**；`dist/` 不入库。

## 目录与职责

| 路径 | 职责 |
| --- | --- |
| `main.cjs` | 主进程：窗口/托盘/快捷键、透明穿透 IPC、本地静态服务器（端口从 18761 起自动回退）、`/thumb/` 缩略图缓存、角色下载与切换 IPC、`userData/settings.json` 持久化 |
| `preload.cjs` | `contextBridge` 暴露 `window.petAPI`（drag/setSize/setIgnoreMouse/installedModels/download/switchModel/onCommand…） |
| `index.html` | 桌宠页 DOM + 样式：`#stage` 画布、底部独立 `#dock`（`#hint` 台词、`#hint-marker` 提示点、`#hint-nav`）、`#dragbar` |
| `pet.mjs` | 渲染层全部逻辑：加载模型、`Live2DController` 适配、互动提示、拖动规划、场景/黑底过滤、透明穿透采样、`fit()` 适配、执行/重置 |
| `manager.html` / `manager.mjs` | 角色管理窗口：全部角色列表、缩略图（走 `/thumb/`）、下载进度、切换 |
| `download-character.cjs` | 资源下载器：R2 源、分片 Range、8 并发、`fetchRetry` 重试、`.part` 原子写、`isModelComplete` / `installedModels` |
| `characters.json` | 可下载角色索引（从查看器同步），不入打包逻辑但随应用打包 |
| `start.cjs` | 启动器，清除 `ELECTRON_RUN_AS_NODE` 后 spawn Electron |
| `vendor/live2dengine/` | 复用自查看器的 `controller.mjs`、`portrait-motion.mjs`、Cubism/PIXI 运行时。**尽量不改**，需求优先在 `pet.mjs` 适配层解决 |
| `assets/azurlane-interaction/` | 初始角色 `aerbien_3` 的内置资源（随包）；`_orig_textures/` 为原图备份，不入库 |
| `downloaded-assets/` | **开发实例**下载/放置的角色资源（`npm start` 时）；不入库，见 `.gitignore` |
| `_download_assets.mjs` / `gen_icon.cjs` / `png_tool.cjs` | 一次性脚本：拉初始资源、生成图标、PNG 压缩 |
| `docs/demo.png` | README 示例图 |

## 资源与数据路径（易踩）

- 角色资源目录结构固定：`azurlane-interaction/{catalog,models,assets/live2d,animators,model-audio,…}`；渲染层通过 `/assets/azurlane-interaction/...` 请求。
- **下载目录随模式不同**：
  - 统一共享目录（开发/打包版共用）：默认 `D:/document/live2d/albion-desktop-pet/downloaded-assets/`；优先级：环境变量 `PET_ASSETS_DIR` > `settings.json` 的 `assetsDir`（托盘"修改资源下载位置…"可改，改后重启生效）> 默认值；目录不存在时才回退下面的默认位置
  - 开发（`!app.isPackaged`）默认：`<repo>/downloaded-assets/`
  - 打包版默认：`%APPDATA%/albion-desktop-pet/assets/`
  - 本地服务读取顺序：下载目录 → 内置 `assets/`（asar）回退。
- **资源路径重定向（新角色 404 必查）**：ArtHub 会把新角色资源放在 R2 的 `azurlane-interaction/updates/...` 新目录，站点通过 `arthub-cos-config.js` 的 `assetOverrides` 做映射；`download-character.cjs` 已复用该映射，并以 `catalog.modelUrl` 为模型入口（不再写死 `models/<id>/`），`pet.mjs` 的 `rewriteModelPaths` 也兼容相对引用与绝对语音 URL。
- 设置：`%APPDATA%/albion-desktop-pet/settings.json`（`model`、`size`、`hiRes` 等）。
- 缩略图磁盘缓存：`%APPDATA%/albion-desktop-pet/thumb-cache/<id>.webp`；命中直接回，未命中先查站点 `thumbs/index.json` 的 `azurlane:<id>` 映射（新版缩略图在 `thumbs/updates/...` 子目录，如 moluotuofu_2），索引不可用回退旧路径 `thumbs/azurlane/<id>.webp`；成功后原子写盘，404 记会话级 `thumbMiss` 不写盘。
- 首次运行初始化目录/服务时，**不要**手改 `%APPDATA%` 下已安装数据来“修 bug”，应在源码修。

## 核心不变量（改动前务必理解）

1. **透明穿透**：窗口默认 `setIgnoreMouseEvents(true, {forward:true})`；`pet.mjs` 通过 `readPixels` 采样（`ALPHA_HIT=20`）和 `overlayInteractiveAt()` 判断指针是否落在可见模型/操作栏上，再通过 IPC `pet-set-ignore` 切换。`sampleAlphaAt` 坐标需按渲染分辨率换算；新增可交互 DOM 必须加入 `overlayInteractiveAt` 判定，否则会被穿透导致点不到。
2. **拖动不触发互动 / 不改变窗口尺寸**：`pet-drag` 用整数累加；拖动期间 `main.cjs` 锁定 `dragSize`（`setBounds` 固定宽高）。`startWindowMove` 绑定在 Ctrl+左键 / 右键以及顶部 `#dragbar`。
3. **`fit()` 与缩放**：`fitBoxModel`（`computeFitBox`）在模型加载后锁定初始美术包围盒，resize / 高清切换复用该基准，避免动作期间 `ArtMesh` 临时变透明或撑大时把模型缩成针尖/撑爆；切模型时置 `null` 重新采样。
4. **参数复位**：动作结束回 idle 后由 `scheduleActionCleanup()` 分时调用 `resetModelParameters(true)` 清除动作残留参数（修复 `aersasi_2` 互动后大黑边）；换模型时 `clearActionCleanup()`。不要随意移除。
5. **模型的专属过滤**（加载时执行，隐藏与包围盒排除共用 `backdropHideDrawables`）：
   - `detectBackdropDrawables()`：场景型角色的纯色背景填充板；
   - `detectOversizedMatte()`：超大纯黑蒙层（如 `anninvwang_2`）；
   - `detectDetachedParts()`：`DETACHED_PART_IDS` 白名单里的散落部件；
   - `detectBlackOverlayDrawables()` + `installLoginOverlayHook()`：`login` 动画播放期间临时隐藏全屏黑底，结束后恢复。
   新增特调必须按模型 id 白名单 / 几何+像素特征判定，避免通用阈值误伤其它角色。
6. **互动提示与拖动规划**：
   - 提示点由 `findHintPoint` 在热区多边形与美术包围盒交集内采样，要求 `makeAdapter().hits` 同手势最上层命中是该区域；`#hint-marker` 用 `translate(-7px,-50%)` 让圆点中心对齐提示点，不要在 JS 里再额外偏移坐标。
   - 拖动类互动由 `dragPlans(areaId)` 按 `action_trigger`（type 1 标量 / type 4 数组）、`offset_x/offset_y`、`time` 推导所需位移与按住时间，并检查 `allowedAction`（冷却/姿态/条件）；纯参数区（无法解析到动作）不提示拖动。
   - `dragAmplify()` / `dragPoint()` 把真实拖动的所需位移压缩到约 `DRAG_TARGET_PX=80px`（仅放大，上限 6 倍），位移 <6px 保持原坐标。**修改拖动阈值/放大逻辑时，需同时回归点击与长按**。
   - 「执行」按钮（`executeHint`）按推导出的方案分步 `move` 并保持足够时长再 `end`，不要写死 70px。
7. **点击命中的坐标体系**：`hits` 使用画布 CSS 像素；`localPoint(e)` / `controller.start/move/end` 需保持同一坐标系。舞台四周留 `FIT_MARGIN=12`；顶部 34px 是拖动条，提示点避让。
8. **底部操作栏** `#dock` 与模型区分离（`DOCK_H=92`）：`layoutDock` 按美术下沿动态定位；操作栏与台词栏整体拖动（`bindDockDrag`），位置以相对比例存 `localStorage('petDockPos')`。
9. **高清渲染**：托盘「高清渲染」控制 `hiRes`（URL `hires` 参数），`targetResolution()` 取 `min(2, DPR)`；PIXI 开启 `autoDensity`，resize 时 `app.renderer.resize(cw, ch, res)`（不要漏掉第三参）。
10. **WebGL 自愈**：`webglcontextlost` 监听与 `loadModel` 里的上下文丢失判断会用 `sessionStorage.ctxReload` 限次重载页面；不要把模型绑定状态做成不可重入的全局单例。
11. **性能约定**：`app.ticker.maxFPS = 30`，`antialias:false`，`powerPreference:'low-power'`；`startControllerTick` 按活跃度在 30/20 FPS 间切换（`FPS_ACTIVE/FPS_IDLE/ACTIVE_WINDOW`）。
12. **语音数据源**：以 `model-audio/<id>.json` 的 `voice` / `voiceBank` 为准（`pet.mjs` 加载时合并进 catalog）；相当一部分角色的 `catalog.voice` 是空的，只读 catalog 会导致全部互动静音。`download-character.cjs` 必须同时收集 `model-audio.voice.activeClips` 的 wav URL，否则下载后文件缺失。`voiceClip()` 只按 cue/name 匹配；`touch_idleN`、`touch_dragN` 等动作在源数据里没有专属台词，匹配不到时会上报 `voice-miss`，并非代码漏配。`decodeAudio` 用在途 Promise 去重，避免同一帧多次请求同一条语音。

## 调试与验证

- 打包版/开发版都开启 CDP：`--remote-debugging-port=18762`，可 `curl http://127.0.0.1:18762/json/list` 取 `webSocketDebuggerUrl`，用 CDP `Input.dispatchMouseEvent` 模拟真实点击/拖动、`Runtime.evaluate` 读 DOM 状态。
- 渲染层通过 `POST /__report` 上报，`GET http://127.0.0.1:18761/__report_get` 查看运行日志（`report()` 调用点）。
- **调试钩子 `window.__petDbg` 不得留在提交/打包代码里**：临时注入后必须移除，再 `npm run dist` 并用 `grep -c __petDbg` 确认 asar 内没有残留。
- 端到端验证至少覆盖：加载模型 → 提示点出现/切换 → 真实点击触发动作 → 拖动类提示真实拖动触发 → 「执行」按钮 → 切换/重载模型后状态正常 → 窄窗口/缩放/高清切换不崩。
- 测试中往 `downloaded-assets/` 复制的临时模型，结束后清理；不要改动用户已安装的 `%APPDATA%` 资源来“测试”。
- 后台启动 Electron 实例验证后，注意关闭自己启动的实例再重新打包，避免文件占用/单实例冲突。

## 编码约定

- 语言：注释、UI 文案、提交说明均为简体中文；代码标识符英文。2 空格缩进，单引号，ES2022。
- 主进程 CommonJS（`.cjs`），渲染层 ESM（`.mjs`），通过本地 HTTP 服务加载，无打包器/无构建步骤。
- 新增随包文件必须加入 `package.json` 的 `build.files` 白名单，否则 asar 里没有。
- `pet.mjs` 体量较大（~1600 行），修改时沿用现有分区注释与函数名；不要引入新依赖或构建工具。
- 不要修改 `node_modules/`、`dist/`、`downloaded-assets/`；`vendor/live2dengine/` 为上游拷贝，改动需特别说明理由。
- 安全：本地服务只绑定 `127.0.0.1`，路径解析必须经 `safe()` 防目录穿越；角色 id 只允许 `[a-z0-9_]`；下载写入使用 `.part` 原子替换。
- 提交信息沿用 `feat: … / fix: …` 风格（中文摘要）。仓库远端推送如遇代理/协议问题，可走 GitHub API。

## 常见故障速查

| 现象 | 方向 |
| --- | --- |
| 窗口卡死/拖不动或尺寸乱变 | `pet-drag` 整数化、`dragSize` 锁尺寸、`setBounds` |
| 模型缩成一点/撑满窗口 | `fitBoxModel` 基准包围盒、`detectBackdropDrawables/detectOversizedMatte`、`scheduleActionCleanup` |
| 画面一直空白 | WebGL 上下文丢失自愈、`ctxReload` 限次、`loading` 提示 |
| 场景出现大块纯色边框 | 对应角色的 `detectBackdropDrawables` 判定或 `backdropHideDrawables` |
| 下载失败/很慢 | `fetchRetry` 重试、并发池与 Range 分片、`isModelComplete` 校验 |
| 角色列表图标加载慢 | `/thumb/` 磁盘缓存与 `thumbMiss` |
| 点击/拖动没反应 | 穿透采样 `sampleAlphaAt` / `overlayInteractiveAt`、提示点命中 `findHintPoint`、`dragPlans` 条件与 `dragAmplify` |
