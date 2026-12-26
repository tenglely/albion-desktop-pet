// Electron 主进程：透明无边框置顶桌宠 + 托盘 + 本地静态服务。
const { app, BrowserWindow, Tray, Menu, ipcMain, screen, dialog } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { downloadCharacter, installedModels } = require('./download-character.cjs');

const ROOT = __dirname;
// 可写数据目录（正式版 app.asar 只读，下载的角色与配置必须写到这里）
const DATA = app.getPath('userData');
// 角色资源统一目录：开发实例与打包安装版共用同一份，避免安装版把上千个模型文件堆到 C 盘 userData。
// 优先级：环境变量 PET_ASSETS_DIR > settings.json 的 assetsDir（托盘"资源目录…"可改）> 默认项目目录。
// 目录不存在时回退原位置：安装版 userData/assets，开发版项目 downloaded-assets。
// 注意：path.resolve 会规范成反斜杠，safe 校验用 startsWith(ASSETS_DIR + path.sep) 才能匹配到 path.join 生成的反斜杠路径。
const DEFAULT_ASSETS = 'D:/document/live2d/albion-desktop-pet/downloaded-assets';
function resolveAssetsDir() {
  const fromSettings = loadSettings().assetsDir;
  const cand = path.resolve(process.env.PET_ASSETS_DIR || (typeof fromSettings === 'string' && fromSettings) || DEFAULT_ASSETS);
  if (fs.existsSync(cand)) return cand;
  return app.isPackaged ? path.join(DATA, 'assets') : path.join(ROOT, 'downloaded-assets');
}
const ASSETS_DIR = resolveAssetsDir();
const CATALOG_DIRS = [
  path.join(ASSETS_DIR, 'azurlane-interaction', 'catalog'),
  path.join(ROOT, 'assets', 'azurlane-interaction', 'catalog'),
];
// 当前使用的桌宠模型配置（持久化到 userData/settings.json）
const SETTINGS = path.join(DATA, 'settings.json');
function loadSettings() { try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch { return {}; } }
function saveSettings(obj) { try { fs.writeFileSync(SETTINGS, JSON.stringify(obj)); } catch (e) { console.error('[settings]', e.message); } }

// 当前环境需禁用 Chromium sandbox，否则 GPU 进程无法启动（WebGL 崩溃）。
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu-sandbox');
app.commandLine.appendSwitch('remote-debugging-port', '18762');

const PORT = 18761;
const SIZE_LIMIT = { min: 200, max: 1100 };
const DOCK_H = 92; // 底部独立控制区高度（台词/互动提示栏），窗口总高 = 模型尺寸 + DOCK_H

// ---- 角色索引后台同步 ----
// 随包 characters.json 是旧快照，容易漏掉新皮肤（如 aersasi_4 受缚的幻梦）。
// 每次启动后台拉取上游全量索引，按 id 合并后写入 userData 缓存；本地服务 /characters.json 优先返回缓存。
// 打包版 asar 只读，因此缓存必须落在 DATA；网络失败时沿用内置索引，不影响离线启动。
const CHARACTERS_CACHE = path.join(DATA, 'characters.json');
const CHARACTERS_SOURCES = [
  'https://arthub.skin/azurlane-interaction/characters.json',
  'https://talors1225.github.io/arthub-viewer-web/azurlane-interaction/characters.json',
];
function loadCharactersIndex() {
  for (const file of [CHARACTERS_CACHE, path.join(ROOT, 'characters.json')]) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(j?.characters) && j.characters.length) return j;
    } catch {}
  }
  return { version: 2, source: 'azurlane-interaction', characters: [] };
}
async function fetchRemoteCharacters() {
  for (const url of CHARACTERS_SOURCES) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!r.ok) continue;
      const j = await r.json();
      if (Array.isArray(j?.characters) && j.characters.length > 100) return j;
    } catch (e) { console.log('[characters] 索引源不可用:', url, e.message); }
  }
  return null;
}
async function refreshCharacters() {
  const remote = await fetchRemoteCharacters();
  if (!remote) { console.log('[characters] 后台更新失败，沿用本地索引'); return false; }
  const base = loadCharactersIndex();
  const byId = new Map();
  for (const c of base.characters) if (c?.id) byId.set(c.id, c);
  for (const c of remote.characters) {
    if (c?.id && /^[a-z0-9_]+$/i.test(c.id)) byId.set(c.id, c);
  }
  const merged = { ...base, ...remote, characters: [...byId.values()], syncedAt: new Date().toISOString() };
  try {
    const tmp = CHARACTERS_CACHE + '.part';
    fs.writeFileSync(tmp, JSON.stringify(merged));
    fs.renameSync(tmp, CHARACTERS_CACHE);
    console.log(`[characters] 索引已更新：上游 ${remote.characters.length} 条，合并后 ${merged.characters.length} 条`);
    if (managerWin && !managerWin.isDestroyed()) {
      try { managerWin.webContents.send('pet-characters-updated'); } catch {}
    }
    return true;
  } catch (e) { console.error('[characters] 缓存写入失败:', e.message); return false; }
}
// ---- 角色缩略图磁盘缓存 ----
// 角色管理页每次打开会请求上百张缩略图，之前每次都直接回源（GitHub Pages）实时加载。
// 改为：优先读 userData/thumb-cache 下缓存；未命中（例如新拉取的角色）才实时拉取并落盘。
const THUMB_DIR = path.join(DATA, 'thumb-cache');
// 新角色缩略图不在旧目录 thumbs/azurlane/<id>.webp（如 moluotuofu_2 在 thumbs/updates/20261127-portraits/...），
// 以站点 thumbs/index.json 的 items 映射（azurlane:<id> → 相对路径）为准；index 不可用时回退旧路径拼接。
const THUMB_INDEX_URLS = [
  'https://talors1225.github.io/arthub-viewer-web/thumbs/index.json',
  'https://arthub.skin/thumbs/index.json',
];
const THUMB_URL = 'https://talors1225.github.io/arthub-viewer-web/thumbs/azurlane/';
const THUMB_INDEX_TTL = 60 * 60 * 1000; // 索引缓存 1 小时（约 330KB，不必每次请求都拉）
let thumbIndexPromise = null, thumbIndexAt = 0;
function loadThumbIndex() {
  if (thumbIndexPromise && Date.now() - thumbIndexAt < THUMB_INDEX_TTL) return thumbIndexPromise;
  thumbIndexAt = Date.now();
  thumbIndexPromise = (async () => {
    for (const src of THUMB_INDEX_URLS) {
      try {
        const r = await fetch(src, { signal: AbortSignal.timeout(15000) });
        if (!r.ok) continue;
        const j = await r.json();
        if (j?.items && Object.keys(j.items).length) {
          return { base: src.replace(/index\.json.*$/, ''), items: j.items };
        }
      } catch {}
    }
    thumbIndexPromise = null; // 全部失败不缓存，下一次请求重试
    return null;
  })();
  return thumbIndexPromise;
}
const thumbMiss = new Set(); // 本会话内确认 404 的缩略图，避免反复回源
const saved = loadSettings();
const bootModels = installedModels(CATALOG_DIRS);
const state = {
  hints: false, onTop: true, size: 520, subtitle: true,
  model: bootModels.includes(saved.model) ? saved.model : 'aerbien_3',
  // 高清渲染：Windows 高分屏(如 125% DPI)下 resolution:1 会让渲染 buffer 小于物理像素而发虚。
  // 开启后按设备 DPR 提升 canvas buffer 分辨率，对所有角色生效；默认关闭以省显存。
  hiRes: saved.hiRes !== false,
};
let win = null, tray = null, server = null, managerWin = null;
// 窗口存活检查：销毁后的 BrowserWindow 引用非空但任何方法调用都会抛异常
const winAlive = () => !!win && !win.isDestroyed();

// ---- 透明区域鼠标穿透 ----
// 窗口是整块正方形（模型四周有大片透明空白），默认会把下方其他程序的点击也拦掉。
// 默认让窗口忽略鼠标事件并转发 mousemove；渲染层检测到指针落在可见模型/可操作 UI 上时，
// 通过 pet-set-ignore 临时关闭穿透，其余区域点击全部落到下方程序。
let ignoreMouse = null; // null 表示尚未应用过，首次调用必须真正下发
function setIgnoreMouse(ignore) {
  ignore = !!ignore;
  if (!winAlive() || ignoreMouse === ignore) return;
  ignoreMouse = ignore;
  try { win.setIgnoreMouseEvents(ignore, { forward: ignore }); } catch {}
}

// ---- 本地静态服务器（提供 assets / vendor / html），避免 file:// 下 fetch/音频问题 ----
// 端口被占用时自动向后回退，避免重复启动导致崩溃。
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.wav': 'audio/wav', '.moc3': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
};
// 缩略图：命中本地缓存直接回；未命中才实时拉取，成功后写入缓存供后续复用
async function serveThumb(req, res) {
  const m = /^\/thumb\/([a-z0-9_]+)\.webp$/i.exec(req.url.split('?')[0]);
  if (!m) { res.writeHead(400, { 'Content-Type': 'text/plain' }); return res.end('bad thumb'); }
  const id = m[1];
  const file = path.join(THUMB_DIR, id + '.webp');
  const send = (buf) => {
    res.writeHead(200, {
      'Content-Type': 'image/webp',
      'Cache-Control': 'public, max-age=31536000, immutable',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(buf);
  };
  try {
    if (fs.existsSync(file)) {
      const buf = fs.readFileSync(file);
      if (buf.length) return send(buf);
    }
  } catch {}
  if (thumbMiss.has(id)) { res.writeHead(404); return res.end(); }
  // 缩略图真实地址以 thumbs/index.json 映射为准（新版放在 updates/... 子目录），失败回退旧路径
  const idx = await loadThumbIndex();
  let url = THUMB_URL + id + '.webp';
  if (idx) {
    const p = idx.items['azurlane:' + id];
    if (p) url = idx.base + String(p).replace(/^\/+/, '');
  }
  fetch(url, { signal: AbortSignal.timeout(15000) })
    .then(async r => {
      if (!r.ok) {
        if (r.status === 404) thumbMiss.add(id);
        res.writeHead(r.status === 404 ? 404 : 502);
        return res.end();
      }
      const ct = r.headers.get('content-type') || '';
      if (!/^image\//i.test(ct)) { res.writeHead(502); return res.end(); }
      const buf = Buffer.from(await r.arrayBuffer());
      if (!buf.length) { res.writeHead(502); return res.end(); }
      try {
        fs.mkdirSync(THUMB_DIR, { recursive: true });
        const tmp = file + '.part';
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, file);
      } catch { try { fs.writeFileSync(file, buf); } catch {} }
      send(buf);
    })
    .catch(() => { res.writeHead(502); res.end(); });
}

function startServer(cb) {
  let port = PORT;
  const tryNext = () => {
    const s = http.createServer((req, res) => {
    // 渲染层状态上报（调试用）
    if (req.method === 'POST' && req.url === '/__report') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        global.__petReport = (global.__petReport || '') + body + '\n';
        res.writeHead(200, { 'Access-Control-Allow-Origin': '*' });
        res.end('ok');
      });
      return;
    }
    if (req.url === '/__report_get') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end(global.__petReport || '(no report)');
    }
    if (req.url.startsWith('/thumb/')) return serveThumb(req, res);
    let urlPath = decodeURIComponent(req.url.split('?')[0]);
    // 角色索引优先返回后台同步的缓存，避免静态目录命中旧快照
    if (urlPath === '/characters.json') {
      const body = Buffer.from(JSON.stringify(loadCharactersIndex()));
      res.writeHead(200, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-cache' });
      return res.end(body);
    }
    if (urlPath === '/') urlPath = '/index.html';
    const rel = urlPath.replace(/^\/+/, '');
    // 优先下载目录（开发版为项目 downloaded-assets/，安装版为 userData/assets），回退内置 asar（初始角色）；拒绝越界路径
    // 渲染层请求的是 /assets/azurlane-interaction/...，下载目录内直接是 azurlane-interaction/...，需去掉前缀
    const safe = p => [DATA, ROOT, ASSETS_DIR].some(d => p === d || p.startsWith(d + path.sep));
    const candidates = [
      path.join(ASSETS_DIR, rel.replace(/^assets\//, '')),
      path.join(DATA, rel),
      path.join(ROOT, rel),
    ].filter(safe);
    const pick = candidates.find(p => fs.existsSync(p)) || candidates[0];
    if (!pick) { res.writeHead(403); return res.end(); }
    fs.readFile(pick, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('404 ' + urlPath); }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(pick).toLowerCase()] || 'application/octet-stream',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-cache',
      });
      res.end(data);
    });
    });
    s.once('error', () => {
      if (++port > PORT + 20) { console.error('[pet] no free port, quit'); app.quit(); return; }
      tryNext();
    });
    s.listen(port, '127.0.0.1', () => { server = s; cb(port); });
  };
  tryNext();
}

function sendCmd(cmd) {
  try { if (winAlive()) win.webContents.send('pet-cmd', cmd); } catch {}
}

function placeDefault() {
  if (!winAlive()) return;
  const d = screen.getPrimaryDisplay().workAreaSize;
  const h = state.size + DOCK_H;
  win.setBounds({ x: d.width - state.size - 40, y: d.height - h - 40, width: state.size, height: h });
}

function setSize(size) {
  if (!winAlive()) return;
  size = Math.max(SIZE_LIMIT.min, Math.min(SIZE_LIMIT.max, Math.round(size)));
  // 以模型区中心为锚点缩放，位置不漂移
  const [w, h] = win.getContentSize();
  const [x, y] = win.getPosition();
  const cx = x + w / 2, cy = y + (h - DOCK_H) / 2;
  state.size = size;
  dragSize = null; // 尺寸变化后拖动基准失效
  win.setContentSize(size, size + DOCK_H);
  win.setPosition(Math.round(cx - size / 2), Math.round(cy - size / 2));
  buildTray();
}

function createWindow() {
  const display = screen.getPrimaryDisplay().workAreaSize;
  const SIZE = state.size;
  const HEIGHT = SIZE + DOCK_H;
  win = new BrowserWindow({
    width: SIZE, height: HEIGHT,
    x: display.width - SIZE - 40,
    y: display.height - HEIGHT - 40,
    transparent: true,
    frame: false,
    resizable: true,
    alwaysOnTop: true,
    skipTaskbar: false,
    hasShadow: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(ROOT, 'preload.cjs'),
    },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  setIgnoreMouse(true); // 初始穿透，渲染层首帧后按指针位置接管
  win.on('closed', () => { win = null; });
  win.webContents.on('render-process-gone', (event, details) => {
    console.log('[render-gone]', JSON.stringify(details));
  });
  win.loadURL(`http://127.0.0.1:${state.port || PORT}/index.html?model=${encodeURIComponent(state.model)}&hires=${state.hiRes ? 1 : 0}`);
}

// 角色管理窗口（线上角色下载 / 本地模型切换）
function openManager(mode) {
  if (managerWin && !managerWin.isDestroyed()) {
    managerWin.show(); managerWin.focus();
    try { managerWin.webContents.send('pet-manager-mode', mode); } catch {}
    return;
  }
  managerWin = new BrowserWindow({
    width: 980, height: 700, minWidth: 700, minHeight: 500,
    title: '角色管理 · 阿尔比恩桌宠',
    webPreferences: { nodeIntegration: false, contextIsolation: true, preload: path.join(ROOT, 'preload.cjs') },
  });
  managerWin.on('closed', () => { managerWin = null; });
  managerWin.loadURL(`http://127.0.0.1:${state.port || PORT}/manager.html?mode=${encodeURIComponent(mode)}`);
}

// 选择资源下载目录：写入 settings.json 后重启应用生效（CATALOG_DIRS/静态服务在启动时确定）
async function pickAssetsDir() {
  const r = await dialog.showOpenDialog({
    title: '选择角色资源下载目录',
    defaultPath: ASSETS_DIR,
    properties: ['openDirectory', 'createDirectory'],
    buttonLabel: '使用此目录',
  });
  if (r.canceled || !r.filePaths.length) return;
  const dir = path.resolve(r.filePaths[0]);
  if (dir === ASSETS_DIR) return;
  // 空目录/不含角色的目录也允许（作为新的下载位置），但要明确告知后果
  const hasChars = fs.existsSync(path.join(dir, 'azurlane-interaction', 'catalog')) &&
    installedModels([path.join(dir, 'azurlane-interaction', 'catalog')]).length > 0;
  if (!hasChars) {
    const c = await dialog.showMessageBox({
      type: 'question',
      buttons: ['取消', '仍使用此目录'],
      defaultId: 0, cancelId: 0,
      message: '该目录下没有已下载的角色资源',
      detail: '切换后角色列表将为空，需要重新下载角色。确定要使用该目录吗？\n' + dir,
    });
    if (c.response !== 1) return;
  }
  saveSettings({ ...loadSettings(), assetsDir: dir });
  app.relaunch();
  app.exit(0);
}

function buildTray() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 / 隐藏', click: () => winAlive() && (win.isVisible() ? win.hide() : win.show()) },
    { type: 'separator' },
    { label: '角色新增…', click: () => openManager('add') },
    { label: '角色切换…', click: () => openManager('switch') },
    { type: 'separator' },
    { label: '互动提示', type: 'checkbox', checked: state.hints,
      click: item => { state.hints = item.checked; sendCmd({ type: 'hints', on: item.checked }); buildTray(); } },
    { label: '台词', type: 'checkbox', checked: state.subtitle,
      click: item => { state.subtitle = item.checked; sendCmd({ type: 'subtitle', on: item.checked }); buildTray(); } },
    // 高分屏下提升渲染分辨率消除发虚；对所有角色生效。默认开启，关闭可省显存。
    { label: '高清渲染', type: 'checkbox', checked: state.hiRes,
      click: item => {
        state.hiRes = item.checked;
        saveSettings({ ...loadSettings(), hiRes: state.hiRes });
        sendCmd({ type: 'hi-res', on: state.hiRes });
        buildTray();
      } },
    { label: '窗口置顶', type: 'checkbox', checked: state.onTop,
      click: item => { state.onTop = item.checked; if (winAlive()) win.setAlwaysOnTop(item.checked, 'screen-saver'); buildTray(); } },
    { type: 'separator' },
    // 资源下载位置：显示当前目录，点击可选择新目录（选择后重启生效）
    { label: '资源目录：' + ASSETS_DIR, enabled: false },
    { label: '修改资源下载位置…', click: () => pickAssetsDir() },
    { type: 'separator' },
    { label: '缩放：Ctrl + 滚轮（200 ~ 1000 任意大小）', enabled: false },
    { label: '拖动：Ctrl+左键 / 右键拖动，或拖顶部横条', enabled: false },
    { label: '回到右下角', click: () => placeDefault() },
    { type: 'separator' },
    { label: '重新加载', click: () => { if (winAlive()) win.reload(); } },
    { label: '退出', click: () => app.quit() },
  ]));
}

function createTray() {
  const iconPath = path.join(ROOT, 'icon.png');
  const icon = fs.existsSync(iconPath) ? iconPath : undefined;
  tray = new Tray(icon || require('electron').nativeImage.createEmpty());
  tray.setToolTip('阿尔比恩桌宠 · 香气来朱阁');
  buildTray();
}

// 渲染层 → 主进程
// 拖动位移做小数累加取整：高 DPI 缩放下 screenX 差值是小数（如 125% 缩放时 -0.8），
// 非整数坐标直接传给 win.setPosition() 会挂起 Electron 主进程（实测必现），
// 因此整数部分立即移动、余数留到下次，保证慢速拖动也不丢位移。
// 另外在 125% 等非整数 DPI 下只调 setPosition 会因坐标取整误差让窗口每次移动都变宽 1~2px
// （实测拖 40 次 520→574 越拖越大），所以拖动期间用 setBounds 显式锁定宽高。
let dragAccX = 0, dragAccY = 0;
let dragSize = null; // 拖动期间锁定的窗口尺寸
ipcMain.on('pet-drag', (event, dx, dy) => {
  if (!winAlive()) return;
  const fx = Number(dx), fy = Number(dy);
  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return;
  dragAccX += fx; dragAccY += fy;
  const ix = Math.trunc(dragAccX), iy = Math.trunc(dragAccY);
  if (!ix && !iy) return;
  dragAccX -= ix; dragAccY -= iy;
  const b0 = win.getBounds();
  // 窗口尺寸被滚轮缩放/手动调整后（差值 > 4px，排除 DPI 取整的 ±2px 抖动）重新取基准尺寸
  if (!dragSize || Math.abs(b0.width - dragSize.width) > 4 || Math.abs(b0.height - dragSize.height) > 4) {
    dragSize = { width: b0.width, height: b0.height };
  }
  win.setBounds({
    x: Math.round(b0.x + ix), y: Math.round(b0.y + iy),
    width: dragSize.width, height: dragSize.height,
  });
});
ipcMain.on('pet-resize', (event, size) => setSize(Number(size) || state.size));
// 渲染层根据指针命中的画面/UI 切换穿透状态（只接受桌宠窗口的消息）
ipcMain.on('pet-set-ignore', (event, ignore) => {
  if (!winAlive() || event.sender !== win.webContents) return;
  setIgnoreMouse(ignore);
});
ipcMain.on('pet-toggle-always-on-top', (event, on) => {
  state.onTop = !!on;
  if (win) win.setAlwaysOnTop(!!on, 'screen-saver');
  buildTray();
});
ipcMain.on('pet-hints', (event, on) => {
  state.hints = !!on;
  sendCmd({ type: 'hints', on: state.hints });
  buildTray();
});

// ---- 角色管理 IPC ----
const downloading = new Set();
ipcMain.handle('pet-installed-models', () => installedModels(CATALOG_DIRS));
ipcMain.handle('pet-current-model', () => state.model);
ipcMain.handle('pet-download', async (event, id) => {
  if (downloading.has(id)) return { ok: false, error: '该角色正在下载中' };
  downloading.add(id);
  try {
    const r = await downloadCharacter(id, p => {
      if (managerWin && !managerWin.isDestroyed()) {
        try { managerWin.webContents.send('pet-download-progress', { ...p, id }); } catch {}
      }
    }, ASSETS_DIR);
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    downloading.delete(id);
  }
});
ipcMain.handle('pet-switch-model', async (event, id) => {
  if (!/^[a-z0-9_]+$/i.test(String(id || ''))) return { ok: false, error: '非法角色 id' };
  if (!installedModels(CATALOG_DIRS).includes(id)) return { ok: false, error: '本地未下载该角色' };
  state.model = id;
  saveSettings({ model: id });
  sendCmd({ type: 'switch-model', id });
  try {
    const chars = loadCharactersIndex().characters;
    const c = chars.find(x => x.id === id);
    if (tray && c) tray.setToolTip(`桌宠 · ${c.name}`);
  } catch {}
  return { ok: true };
});
ipcMain.on('pet-close-manager', () => { if (managerWin && !managerWin.isDestroyed()) managerWin.close(); });

// ---- 单实例锁：重复启动时唤起已有窗口而不是崩溃 ----
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();
app.on('second-instance', () => {
  if (winAlive()) { win.show(); win.focus(); }
});

app.whenReady().then(() => {
  startServer(port => {
    state.port = port;
    createWindow();
    createTray();
  });
  void refreshCharacters(); // 后台同步最新角色索引，不阻塞窗口启动
});
app.on('window-all-closed', () => { /* 桌宠常驻，关闭窗口不退出 */ });
app.on('before-quit', () => { if (server) server.close(); });
