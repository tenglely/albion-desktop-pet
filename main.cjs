// Electron 主进程：透明无边框置顶桌宠 + 托盘 + 本地静态服务。
const { app, BrowserWindow, Tray, Menu, ipcMain, screen } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { downloadCharacter, installedModels } = require('./download-character.cjs');

const ROOT = __dirname;
// 可写数据目录（正式版 app.asar 只读，下载的角色与配置必须写到这里）
const DATA = app.getPath('userData');
const ASSETS_DIR = path.join(DATA, 'assets');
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
const saved = loadSettings();
const bootModels = installedModels(CATALOG_DIRS);
const state = {
  hints: false, onTop: true, size: 520, subtitle: true,
  model: bootModels.includes(saved.model) ? saved.model : 'aerbien_3',
};
let win = null, tray = null, server = null, managerWin = null;
// 窗口存活检查：销毁后的 BrowserWindow 引用非空但任何方法调用都会抛异常
const winAlive = () => !!win && !win.isDestroyed();

// ---- 本地静态服务器（提供 assets / vendor / html），避免 file:// 下 fetch/音频问题 ----
// 端口被占用时自动向后回退，避免重复启动导致崩溃。
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.wav': 'audio/wav', '.moc3': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
};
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
    let urlPath = decodeURIComponent(req.url.split('?')[0]);
    if (urlPath === '/') urlPath = '/index.html';
    const rel = urlPath.replace(/^\/+/, '');
    // 优先 userData（运行时下载的角色），回退内置 asar（初始角色）；拒绝越界路径
    const safe = p => p === DATA || p === ROOT || p.startsWith(DATA + path.sep) || p.startsWith(ROOT + path.sep);
    const candidates = [path.join(DATA, rel), path.join(ROOT, rel)].filter(safe);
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
  win.on('closed', () => { win = null; });
  win.webContents.on('render-process-gone', (event, details) => {
    console.log('[render-gone]', JSON.stringify(details));
  });
  win.loadURL(`http://127.0.0.1:${state.port || PORT}/index.html?model=${encodeURIComponent(state.model)}`);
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
    { label: '窗口置顶', type: 'checkbox', checked: state.onTop,
      click: item => { state.onTop = item.checked; if (winAlive()) win.setAlwaysOnTop(item.checked, 'screen-saver'); buildTray(); } },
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
ipcMain.on('pet-drag', (event, dx, dy) => {
  if (!win) return;
  const [x, y] = win.getPosition();
  win.setPosition(x + dx, y + dy);
});
ipcMain.on('pet-resize', (event, size) => setSize(Number(size) || state.size));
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
    const chars = JSON.parse(fs.readFileSync(path.join(ROOT, 'characters.json'), 'utf8')).characters;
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
});
app.on('window-all-closed', () => { /* 桌宠常驻，关闭窗口不退出 */ });
app.on('before-quit', () => { if (server) server.close(); });
