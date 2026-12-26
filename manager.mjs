// 角色管理窗口：线上角色下载 + 本地模型切换
const api = window.petAPI;
const grid = document.getElementById('grid');
const empty = document.getElementById('empty');
const statusEl = document.getElementById('status');
const countsEl = document.getElementById('counts');
const searchEl = document.getElementById('search');
const hintline = document.getElementById('hintline');
const tabs = { add: document.getElementById('tab-add'), switch: document.getElementById('tab-switch') };

// 缩略图走本地服务：命中磁盘缓存直接返回，未命中（新角色）才实时拉取并缓存
const THUMB = '/thumb/';
const params = new URLSearchParams(location.search);
let mode = params.get('mode') === 'switch' ? 'switch' : 'add';
let all = [], installed = new Set(), current = '';
const busy = new Map();

const setStatus = (text) => { statusEl.textContent = text; };

async function loadCharacters() {
  const res = await fetch('/characters.json');
  if (!res.ok) throw new Error('角色列表读取失败');
  const data = await res.json();
  all = (data.characters || []).filter(c => c.type === 'live2d');
}

async function refreshInstalled() {
  installed = new Set(await api.installedModels());
  current = await api.currentModel();
}

function esc(s) { return String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])); }

function render() {
  const q = searchEl.value.trim().toLowerCase();
  const list = (mode === 'switch' ? all.filter(c => installed.has(c.id)) : all)
    .filter(c => !q || (c.name || '').toLowerCase().includes(q) || (c.characterName || '').toLowerCase().includes(q) || (c.skinName || '').toLowerCase().includes(q));
  grid.innerHTML = list.map(c => {
    const isInstalled = installed.has(c.id);
    const isCurrent = current === c.id;
    const p = busy.get(c.id);
    let button;
    if (mode === 'switch') {
      button = `<button class="button ${isCurrent ? 'ghost' : 'switch'}" data-act="switch" data-id="${esc(c.id)}" ${isCurrent || busy.size ? 'disabled' : ''}>${isCurrent ? '当前使用中' : '切换为桌宠'}</button>`;
    } else if (isInstalled) {
      button = `<button class="button ghost" data-act="switch" data-id="${esc(c.id)}" ${busy.size ? 'disabled' : ''}>${isCurrent ? '当前使用中' : '切换到此'}</button>`;
    } else {
      button = `<button class="button" data-act="download" data-id="${esc(c.id)}" ${busy.size ? 'disabled' : ''}>${p ? '下载中…' : '下载'}</button>`;
    }
    const thumb = isInstalled || mode === 'add'
      ? `<img class="thumb" src="${THUMB}${esc(c.id)}.webp" loading="lazy" alt="" onerror="this.outerHTML='<div class=thumb-missing>暂无预览</div>'">`
      : `<div class="thumb-missing">暂无预览</div>`;
    const pct = p ? Math.round(p.done / Math.max(1, p.total) * 100) : 0;
    return `<div class="card ${isCurrent ? 'current' : ''} ${p ? 'busy' : ''}" data-card="${esc(c.id)}">
      ${thumb}
      <div class="body">
        <div class="name" title="${esc(c.name)}">${esc(c.characterName || c.name)}</div>
        <div class="skin" title="${esc(c.skinName)}">${esc(c.skinName || '')}</div>
        <div class="meta"><span>${esc(c.id)}</span>${isInstalled ? '<span class="badge">已下载</span>' : ''}</div>
        ${button}
        <div class="bar"><i style="width:${pct}%"></i></div>
      </div>
    </div>`;
  }).join('');
  empty.hidden = list.length > 0;
  countsEl.textContent = `${list.length} 个角色 · 本地已下载 ${installed.size} 个 · 当前 ${current || '—'}`;
  hintline.textContent = mode === 'add'
    ? '仅显示可用于桌宠的 Live2D 角色。下载完成后可在「角色切换」中选用，也可直接在此切换。'
    : '从本地已下载的角色中选择桌宠。想添加更多角色请切换到「角色新增」。';
  for (const k of Object.keys(tabs)) tabs[k].classList.toggle('active', k === mode);
}

function setMode(next) {
  mode = next;
  searchEl.value = '';
  render();
}

async function doDownload(id) {
  busy.set(id, { done: 0, total: 1 });
  render();
  setStatus('开始下载 ' + id + '…');
  try {
    const r = await api.download(id);
    if (!r?.ok) throw new Error(r?.error || '下载失败');
    installed.add(id);
    setStatus(`${id} 下载完成（${r.files} 个文件，${(r.bytes / 1048576).toFixed(1)} MB）`);
  } catch (e) {
    setStatus('下载失败：' + e.message);
  } finally {
    busy.delete(id);
    render();
  }
}

async function doSwitch(id) {
  setStatus('正在切换模型…');
  try {
    const r = await api.switchModel(id);
    if (!r?.ok) throw new Error(r?.error || '切换失败');
    current = id;
    setStatus('已切换为 ' + id);
    render();
  } catch (e) {
    setStatus('切换失败：' + e.message);
  }
}

grid.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn || btn.disabled) return;
  const { act, id } = btn.dataset;
  if (act === 'download') doDownload(id);
  else if (act === 'switch') doSwitch(id);
});

searchEl.addEventListener('input', render);
tabs.add.addEventListener('click', () => setMode('add'));
tabs.switch.addEventListener('click', () => setMode('switch'));
document.getElementById('refresh').addEventListener('click', async () => { await refreshInstalled(); render(); setStatus('本地列表已刷新'); });
document.getElementById('close').addEventListener('click', () => api.closeManager());

api.onDownloadProgress?.(p => {
  if (!p?.id) return;
  busy.set(p.id, p);
  const card = grid.querySelector(`[data-card="${p.id}"]`);
  if (card) {
    card.classList.add('busy');
    const bar = card.querySelector('.bar > i');
    if (bar) bar.style.width = Math.round(p.done / Math.max(1, p.total) * 100) + '%';
  }
  setStatus(`${p.id}: ${p.label || p.phase} (${p.done}/${p.total}${p.bytes ? ` · ${(p.bytes / 1048576).toFixed(1)} MB` : ''})`);
});
api.onManagerMode?.(m => setMode(m));
// 启动时后台同步完毕、管理窗口已打开时自动刷新列表（新皮肤无需重开窗口）
api.onCharactersUpdated?.(() => {
  loadCharacters().then(() => {
    render();
    setStatus('角色索引已更新');
  }).catch(() => {});
});

(async () => {
  try {
    setStatus('加载角色列表…');
    await Promise.all([loadCharacters(), refreshInstalled()]);
    render();
    setStatus('就绪');
  } catch (e) {
    setStatus('初始化失败：' + e.message);
  }
})();
