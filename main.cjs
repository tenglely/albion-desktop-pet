// Electron 主进程：透明无边框置顶桌宠 + 托盘 + 本地静态服务。
const { app, BrowserWindow, Tray, Menu, ipcMain, screen } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');

// 当前环境需禁用 Chromium sandbox，否则 GPU 进程无法启动（WebGL 崩溃）。
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu-sandbox');
app.commandLine.appendSwitch('remote-debugging-port', '18762');

const ROOT = __dirname;
const PORT = 18761;
const SIZE_LIMIT = { min: 200, max: 1100 };
const state = { hints: false, onTop: true, size: 520, subtitle: true };
let win = null, tray = null, server = null;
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
    const filePath = path.join(ROOT, urlPath.replace(/^\/+/, ''));
    if (!filePath.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('404 ' + urlPath); }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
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
  win.setBounds({ x: d.width - state.size - 40, y: d.height - state.size - 40, width: state.size, height: state.size });
}

function setSize(size) {
  if (!winAlive()) return;
  size = Math.max(SIZE_LIMIT.min, Math.min(SIZE_LIMIT.max, Math.round(size)));
  // 以窗口中心为锚点缩放，位置不漂移
  const [w, h] = win.getContentSize();
  const [x, y] = win.getPosition();
  const cx = x + w / 2, cy = y + h / 2;
  state.size = size;
  win.setContentSize(size, size);
  win.setPosition(Math.round(cx - size / 2), Math.round(cy - size / 2));
  buildTray();
}

function createWindow() {
  const display = screen.getPrimaryDisplay().workAreaSize;
  const SIZE = state.size;
  win = new BrowserWindow({
    width: SIZE, height: SIZE,
    x: display.width - SIZE - 40,
    y: display.height - SIZE - 40,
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
  win.loadURL(`http://127.0.0.1:${state.port || PORT}/index.html`);
}

function buildTray() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 / 隐藏', click: () => winAlive() && (win.isVisible() ? win.hide() : win.show()) },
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
  buildTray();
});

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
