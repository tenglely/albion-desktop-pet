// 阿尔比恩桌宠渲染层：加载本地 Live2D 模型，复用原查看器 controller 实现点击互动。
// 互动提示（点这里/长按这里/从这里拖动 + 下一处导航）移植自 arthub-viewer-web 查看器。
import { Live2DController, voiceClip, motionCue, highestFavor } from './vendor/live2dengine/controller.mjs';
import { configurePortraitMotions } from './vendor/live2dengine/portrait-motion.mjs';

// 当前模型：由主进程通过 URL 参数下发，运行时可经托盘「角色切换」热切换
let MODEL_ID = new URLSearchParams(location.search).get('model') || 'aerbien_3';
// 高清渲染：高分屏（如 125% DPI）下 resolution:1 会让 canvas buffer 小于物理像素而发虚。
// 开启后按设备 DPR 提升渲染 buffer，对所有角色生效；默认开启。
let hiRes = new URLSearchParams(location.search).get('hires') !== '0';
// 渲染倍率：高清取设备 DPR（封顶 2，兼顾清晰度与显存/性能）；普通固定 1。
function targetResolution() {
  return hiRes ? Math.min(2, Math.max(1, window.devicePixelRatio || 1)) : 1;
}
const BASE = '/assets/azurlane-interaction';
const PIXI = window.PIXI;
const stage = document.getElementById('stage');
const loading = document.getElementById('loading');
const dock = document.getElementById('dock');
const hint = document.getElementById('hint');
const hintMarker = document.getElementById('hint-marker');
const hintText = document.getElementById('hint-marker-text');
const hintNav = document.getElementById('hint-nav');
const hintCount = document.getElementById('hint-count');
const nextBtn = document.getElementById('next-hint');
const execBtn = document.getElementById('exec-hint');
const resetBtn = document.getElementById('reset-hint');
const tipsBtn = null; // 提示开关已移至托盘菜单，不再显示屏幕按钮

let app, live, internal, controller, catalog, indexes, look = { x: 0, y: 0 };
let hotspots = [], audioCtx, buffers = new Map(), currentVoice = null;
// ---- 场景型角色的纯色背景填充板过滤 ----
// 部分场景型角色（如 sebao_2「布偶熊里面的是……？」）的 moc3 里带有一组覆盖整个画布的纯色矩形 ArtMesh
// （贴图中一小块纯色被拉伸铺满作为背景衬底），在透明桌宠窗口里会显示为一大块纯色边框。
// 加载时识别「四边形 + 覆盖大半画布 + 不透明 + 贴图颜色均匀」的图层，若所在部件全是这类图层就常驻隐藏。
let backdropHideDrawables = new Set();
// ---- login 动画黑底过滤状态 ----
let modelTextures = []; // 当前模型贴图 URL（model3.FileReferences.Textures 重写后的本地路径）
let loginActive = false; // login 动画播放中：期间隐藏大面积纯黑底图
let loginHideDrawables = new Set(); // 需要强制透明的 drawable 下标
let loginBlackCache = null; // 检测结果缓存（换模型时清空）
let loginClearTimer = 0;
let destroyed = false;
let naturalW = 0;

// ---- 互动提示状态 ----
const HINT_LABELS = { tap: '点这里', hold: '长按这里', drag: '从这里拖动' };
const HINT_SAMPLES = [.5, .25, .75, .125, .875, .375, .625, .04, .96];
// 互动提示默认关闭（由托盘菜单开启）。状态存 localStorage：WebGL 上下文丢失自愈重载后能恢复，
// 避免重载后提示开关丢失导致提示栏卡住不动。
let hintsEnabled = (() => { try { return localStorage.getItem('petHints') === '1'; } catch { return false; } })();
let hintCandidates = [];
let hintAreaId = null;
let hintManual = false;
let hintVisits = new Map(); // 区域 → 被提示选中的次数，用于均衡轮换
let hintAdvance = false;    // 真实互动发生后强制推进到下一处
let hintInteractionCount = 0; // 跟踪 controller.state.interactions 变化
let lastHintSig = '';
let lastCandidatesKey = '';
let zeroCandidateTicks = 0; // 候选枯竭（0 或 1）持续轮数：桌宠无手动切姿态 UI，超时主动换 idle 打破停滞
let lastInteractAt = Date.now(); // 上次真实互动时间，用于判断候选停滞是否因"已点完当前姿态"

function polygonContains(x, y, vertices) {
  let inside = false;
  for (let i = 0, j = vertices.length - 2; i < vertices.length; j = i, i += 2) {
    const xi = vertices[i], yi = vertices[i + 1], xj = vertices[j], yj = vertices[j + 1];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('配置读取失败 ' + url + ' ' + res.status);
  return res.json();
}

function rewriteModelPaths(settings, modelPath) {
  // 把模型引用统一成本地可请求路径：
  // - 绝对 /azurlane-interaction/...（旧角色）→ /assets/azurlane-interaction/...
  // - 相对 model3 的引用（新角色贴图/动作）按 model3 所在目录补全
  // - 绝对 http(s) URL 取 pathname 再映射到本地 /assets（新角色语音等）
  const f = settings.FileReferences;
  const dir = (modelPath || '').replace(/[^/]+$/, '');
  const fix = p => {
    if (typeof p !== 'string' || !p) return p;
    if (p.startsWith('/azurlane-interaction/')) return '/assets' + p;
    if (/^https?:\/\//i.test(p)) {
      try { const q = new URL(p).pathname; if (q.startsWith('/azurlane-interaction/')) return '/assets' + q; } catch {}
      return p;
    }
    if (p.startsWith('/')) return p;
    try { return new URL(p, location.origin + dir).pathname; } catch { return p; }
  };
  if (f) {
    f.Moc = fix(f.Moc);
    f.Physics = fix(f.Physics);
    f.Pose = fix(f.Pose);
    if (Array.isArray(f.Textures)) f.Textures = f.Textures.map(fix);
    for (const group of Object.values(f.Motions || {})) for (const c of group) c.File = fix(c.File);
  }
  return settings;
}

// 语音 URL 统一成本地 /assets/... 路径（新角色语音数据里是绝对 https 地址）
function localVoiceUrl(u) {
  if (typeof u !== 'string' || !u) return '';
  if (/^https?:\/\//i.test(u)) {
    try { const p = new URL(u).pathname; if (p.startsWith('/azurlane-interaction/')) return '/assets' + p; } catch {}
  }
  return '/assets' + u;
}

// 同一条语音可能在一帧内被多个事件同时请求；复用在途 Promise，避免重复 fetch/叠播。
const pendingDecodes = new Map();
async function decodeAudio(url) {
  if (buffers.has(url)) return buffers.get(url);
  if (pendingDecodes.has(url)) return pendingDecodes.get(url);
  const task = (async () => {
    const res = await fetch(url);
    if (!res.ok) throw new Error('音频读取失败 ' + res.status);
    const buf = await audioCtx.decodeAudioData(await res.arrayBuffer());
    buffers.set(url, buf);
    return buf;
  })();
  pendingDecodes.set(url, task);
  try { return await task; } finally { pendingDecodes.delete(url); }
}

function stopVoice() {
  if (currentVoice) { try { currentVoice.stop(); } catch {} currentVoice = null; }
}

async function playClip(clip) {
  if (!clip?.url) return;
  const localUrl = localVoiceUrl(clip.url);
  try {
    if (!audioCtx || audioCtx.state === 'suspended') {
      audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
      await audioCtx.resume();
    }
    const buffer = await decodeAudio(localUrl);
    stopVoice();
    const src = audioCtx.createBufferSource();
    src.buffer = buffer;
    const gain = audioCtx.createGain();
    gain.gain.value = 0.9;
    src.connect(gain); gain.connect(audioCtx.destination);
    src.onended = () => { if (currentVoice === src) currentVoice = null; };
    currentVoice = src;
    src.start();
    showHint(clip.text || clip.name);
  } catch (e) {
    console.warn('语音播放失败', clip?.name, e);
  }
}

async function playVoice(cue) {
  if (!catalog?.voice) return;
  let clip = voiceClip(catalog, cue, controller?.state?.favor || 0);
  // favor 恒为最高只为放开 _ex 动作（本作并无 _ex 动画），语音因此可能选中很短的誓约版
  // （如 touch_head_ex1100 仅 9s，而动画 25s），造成后半段长时间静音。
  // 若选中的台词明显短于当前动画、且普通版更完整，则改用普通版铺满动画。
  const duration = Number(controller?.duration) || 0;
  if (clip && duration > 12 && (clip.seconds || 0) < duration * 0.6) {
    const normal = voiceClip(catalog, cue, 0);
    if (normal && (normal.seconds || 0) > (clip.seconds || 0)) clip = normal;
  }
  // 语音数据本身不存在对应 cue（如 touch_idleN / touch_dragN 在原游戏里就没有专属台词）时，
  // 明确上报，便于区分「没匹配上」和「真的没语音」。
  if (!clip) report({ level: 'voice-miss', cue, model: MODEL_ID });
  await playClip(clip);
}

// 点击没有触发动作时：随机播一条语音（避免连续重复同一条）
let lastRandomVoice = -1;
async function playRandomVoice() {
  const clips = catalog?.voice?.activeClips || [];
  if (!clips.length) return;
  let i = Math.floor(Math.random() * clips.length);
  if (clips.length > 1 && i === lastRandomVoice) i = (i + 1) % clips.length;
  lastRandomVoice = i;
  report({ level: 'random-voice', name: clips[i].name, seconds: Math.round(clips[i].seconds || 0) });
  await playClip(clips[i]);
}

// ---- 台词补全（游戏官方台词库，按 skinId 索引）----
// ArtHub 的 model-audio 中部分皮肤（如 aerbien_5、kongxiang_2）的 touch/get 等常用语音 text 为空，
// 语音播放时台词栏只能显示英文 clip 名。用游戏台词库按 skinId + cue 补齐缺失的中文台词。
let wordsBySkin = null;
let skinIdById = new Map();
getJson('/assets/words.json').then(j => {
  wordsBySkin = j?.words || null;
  if (catalog) fillCaptions(catalog, MODEL_ID);
}).catch(() => {});
// 部分 catalog 的 skinId 为 0（如 aerbien_5），真实 skinId 在角色索引 characters.json 里。
getJson('/characters.json').then(j => {
  skinIdById = new Map((j?.characters || [])
    .filter(c => c?.id && c?.skinId)
    .map(c => [c.id, String(c.skinId)]));
  if (catalog) fillCaptions(catalog, MODEL_ID);
}).catch(() => {});
const CAPTION_CUE = {
  touch_1: 'touch', touch: 'touch', touch_2: 'touch2',
  touch_special: 'touch2', touch_head: 'headtouch', get: 'unlock',
};
function captionFor(words, cue) {
  if (!words || !cue) return '';
  // 誓约/特殊版语音（如 detail_ex1100）在词库里只存基础 cue
  const plain = String(cue).replace(/_ex\d+$/, '');
  const m = /^main_(\d+)$/.exec(plain);
  if (m && !words[plain]) {
    const parts = String(words.main || '').split('|').map(s => s.trim()).filter(Boolean);
    return parts[Number(m[1]) - 1] || parts[0] || '';
  }
  return words[CAPTION_CUE[plain] || plain] || words[CAPTION_CUE[cue] || cue] || '';
}
function fillCaptions(cat, id = MODEL_ID) {
  const skinId = skinIdById.get(id) || (cat?.skinId ? String(cat.skinId) : '');
  const words = wordsBySkin?.[skinId];
  if (!words) return;
  for (const clip of [...(cat?.voice?.activeClips || []), ...(cat?.voice?.clips || [])]) {
    if (!clip.text) clip.text = captionFor(words, clip.cue || clip.name);
  }
}

let hintTimer;
function report(obj) {
  try { fetch('/__report', { method: 'POST', body: JSON.stringify(obj) }); } catch {}
}
window.addEventListener('error', e => report({ level: 'error', msg: e.message, src: e.filename, line: e.lineno }));
window.addEventListener('unhandledrejection', e => report({ level: 'rejection', msg: String(e.reason?.message || e.reason) }));

// 台词字幕显隐（托盘「台词」控制，默认显示）
let subtitleVisible = (() => { try { return localStorage.getItem('petSubtitle') !== '0'; } catch { return true; } })();
function showHint(text) {
  if (!text || !subtitleVisible) return;
  hint.textContent = text.length > 60 ? text.slice(0, 59) + '…' : text;
  hint.classList.add('show');
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => hint.classList.remove('show'), 4200);
}

// ---- adapter：把 controller 的指令接到本地渲染/音频 ----
let playSeq = 0; // adapter.play 调用计数：检测一次点击是否触发了动作
function makeAdapter() {
  return {
    sound: (bank, cue, options = {}) => {
      report({ level: 'sound', bank, cue, voice: !!options.voice });
      if (options.voice) playVoice(cue);
    },
    stopAudio: stopVoice,
    play: async (name, loop) => {
      report({ level: 'play', name, loop });
      if (!live || !name) return false;
      playSeq++; // 记录动作触发，用于判断点击是否产生了动作反馈
      const started = await live.motion(name, 0, 3);
      report({ level: 'play-result', name, started });
      return !!started;
    },
    finish: () => { scheduleActionCleanup(); },
    idle: () => {},
    parameter: id => {
      const i = indexes.get(id);
      return i === undefined ? undefined : internal.coreModel.getModel().parameters.values[i];
    },
    look: () => look,
    hits: (x, y) => {
      if (!live) return [];
      const p = live.toModelPosition(new PIXI.Point(x, y));
      const d = internal.coreModel.getModel().drawables;
      const hits = [];
      for (const h of hotspots) {
        const i = h.index;
        const vertices = internal.getDrawableVertices(i);
        if (!vertices || !vertices.length) continue;
        let hit = false;
        if (h.precision === 1) hit = polygonContains(p.x, p.y, vertices);
        else {
          let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
          for (let j = 0; j < vertices.length; j += 2) {
            minX = Math.min(minX, vertices[j]); maxX = Math.max(maxX, vertices[j]);
            minY = Math.min(minY, vertices[j + 1]); maxY = Math.max(maxY, vertices[j + 1]);
          }
          hit = p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY;
        }
        if (hit) hits.push({ id: h.id, order: d.renderOrders[i] });
      }
      return hits.sort((a, b) => b.order - a.order).map(h => h.id);
    },
    // 命中区顶点换算到画布坐标（用于互动提示定位）
    polygons: () => hotspots.map(h => {
      const vertices = internal.getDrawableVertices(h.index);
      if (!vertices || !vertices.length) return null;
      const pts = [];
      for (let j = 0; j < vertices.length; j += 2) {
        const p = new PIXI.Point(vertices[j], vertices[j + 1]);
        internal.localTransform.apply(p, p);
        live.worldTransform.apply(p, p);
        pts.push([p.x, p.y]);
      }
      return { id: h.id, vertices: pts };
    }).filter(Boolean),
    volume: () => {},
  };
}

function localPoint(event) {
  const rect = app.view.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

// ---- 互动提示（参考 arthub-viewer-web 的 hint / next 逻辑）----
// 可见美术画面的包围盒（画布坐标）：遍历非热区、带贴图、当前不透明的 drawable。
// 模型里 Touch* 热区是 4 顶点隐形标记，其中一批被摆在画面下方/画布外的空白处
// （如 TouchDrag7/8/9/13/14、TouchIdle*、TouchDrag18），提示点若落在那里会远离角色，
// 因此需要用美术包围盒把候选点限制在画面上：热区完全在画面外则跳过。
function artBounds() {
  try {
    const d = internal.coreModel.getModel().drawables;
    const hot = new Set(hotspots.map(h => h.index));
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    const p = new PIXI.Point();
    for (let i = 0; i < d.count; i++) {
      if (hot.has(i) || backdropHideDrawables.has(i) || artExcludeIdx.has(i)) continue;
      const uv = d.vertexUvs && d.vertexUvs[i];
      if (!uv || !uv.length) continue; // 无 UV 的是隐形标记，不算画面
      if (d.opacities && d.opacities[i] < 0.02) continue; // 当前隐藏的图层不算
      const vp = internal.getDrawableVertices(i);
      if (!vp || !vp.length) continue;
      for (let j = 0; j < vp.length; j += 2) {
        p.set(vp[j], vp[j + 1]);
        internal.localTransform.apply(p, p);
        live.worldTransform.apply(p, p);
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
    }
    if (!(minX <= maxX && minY <= maxY)) return null;
    return { minX, maxX, minY, maxY };
  } catch { return null; }
}

// ---- 底部提示栏贴紧模型 ----
// 画布是正方形，美术画面上下留有透明空白，操作栏固定贴窗口底部会离模型很远。
// 按美术包围盒下沿动态定位 #dock：紧贴模型下方并夹在窗口内。
// 待机时角色/拖尾会上下摆动（实测下沿浮动 40px+），逐帧跟随会让提示栏跟着抖，
// 因此在加载/缩放后先采样约 4 秒，取中位数下沿作为固定锚点：提示栏稳定且贴近角色，
// 拖尾偶尔摆到更低处时只是从半透明提示栏后方经过，不影响操作。
const DOCK_GAP = 4;
let dockAnchorY = -1; // 美术画面下沿稳定锚点（CSS px），-1 表示尚未采样
let dockAnchorW = 0;  // 采样时的画布宽度，窗口缩放时按比例换算锚点
let dockSampling = 0;
let dockSampleTimer = 0;
let dockTop = -1;
// 用户拖动偏移：把操作栏(#hint-nav)与台词栏(#hint)作为 #dock 内整体一起移动。
// 以「采样时窗口宽高的比例」存储，窗口缩放后位置按相对比例保持；null 表示跟随自动锚点。
const DOCK_POS_KEY = 'petDockPos';
let dockUserPos = null; // { fx, fy }：dock 左上角相对窗口宽/高的比例（0~1）
try {
  const raw = JSON.parse(localStorage.getItem(DOCK_POS_KEY) || 'null');
  if (raw && Number.isFinite(raw.fx) && Number.isFinite(raw.fy)) {
    dockUserPos = { fx: Math.max(0, Math.min(1, raw.fx)), fy: Math.max(0, Math.min(1, raw.fy)) };
  }
} catch {}
function saveDockUserPos() {
  try { localStorage.setItem(DOCK_POS_KEY, JSON.stringify(dockUserPos)); } catch {}
}
function sampleDockAnchor(ms = 4000, settle = 600) {
  clearTimeout(dockSampling);
  const t0 = performance.now();
  const maxSane = stage.clientHeight + 40; // 过滤个别动作帧里飞出画布的特效图层（实测会出现 maxY≈7000 的离群值）
  const ys = [];
  const step = () => {
    if (!live || destroyed) return;
    const el = performance.now() - t0;
    if (el >= settle) {
      const b = artBounds();
      if (b && b.maxY > 0 && b.maxY <= maxSane) ys.push(b.maxY);
    }
    if (el < ms) { dockSampling = setTimeout(step, 120); return; }
    if (ys.length) {
      ys.sort((a, b) => a - b);
      dockAnchorY = ys[Math.floor(ys.length / 2)];
      dockAnchorW = stage.clientWidth;
      layoutDock(true);
    }
  };
  step();
}
// 窗口缩放/拖动会连续触发 resize：防抖后再重新采样，避免拖动过程中反复重测
function scheduleDockAnchor(delay = 600) {
  clearTimeout(dockSampleTimer);
  dockSampleTimer = setTimeout(() => sampleDockAnchor(), delay);
}
function layoutDock(force) {
  if (!dock) return;
  const W = window.innerWidth, H = window.innerHeight;
  const h = dock.offsetHeight || 56;
  let top;
  if (dockUserPos) {
    // 用户自定义位置：按窗口比例换算，拖动/缩放窗口时保持在相对位置
    top = Math.round(dockUserPos.fy * H);
  } else {
    let bottom = null;
    if (dockAnchorY >= 0) {
      const cw = stage.clientWidth || dockAnchorW || 1;
      bottom = dockAnchorW ? dockAnchorY * (cw / dockAnchorW) : dockAnchorY;
    } else if (live) {
      const b = artBounds();
      if (b) bottom = b.maxY;
    }
    top = bottom != null ? Math.ceil(bottom) + DOCK_GAP : H - h;
  }
  top = Math.max(0, Math.min(top, H - h));
  // 水平偏移：用户拖动后按 fx 比例换算 translateX，窗口缩放时保持相对位置
  const shiftX = dockUserPos ? Math.round((dockUserPos.fx - 0.5) * W) : 0;
  if (!force && dockTop >= 0 && Math.abs(top - dockTop) < 6 && dockShiftX === shiftX) return;
  dockTop = top;
  dockShiftX = shiftX;
  dock.style.top = top + 'px';
  dock.style.transform = shiftX ? `translateX(${shiftX}px)` : '';
}
let dockShiftX = null;

// ---- 操作栏 + 台词栏整体拖动 ----
// 把手 #dock-grip 与 #hint-nav、#hint 同处 #dock 容器，拖动把手即整体一起移动。
function bindDockDrag() {
  const grip = document.getElementById('dock-grip');
  if (!grip) return;
  let dragging = false, startX = 0, startY = 0, baseTop = 0, moved = false;
  grip.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    dragging = true; moved = false;
    startX = e.clientX; startY = e.clientY;
    baseTop = dock.getBoundingClientRect().top;
    grip.setPointerCapture(e.pointerId);
  });
  grip.addEventListener('pointermove', e => {
    if (!dragging) return;
    const dx = e.clientX - startX, dy = e.clientY - startY;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2 && !moved) return;
    moved = true;
    const W = window.innerWidth, H = window.innerHeight;
    const h = dock.offsetHeight || 56;
    // 纵向：以当前 dock 矩形为基准，限制在窗口内
    let top = Math.max(0, Math.min(baseTop + dy, H - h));
    // 横向：dock 宽度撑满窗口，用 transform 平移实现水平移动，限制在 ±窗口内
    let left = Math.max(-W / 2, Math.min(W / 2, dx));
    dock.style.top = Math.round(top) + 'px';
    dock.style.transform = `translateX(${Math.round(left)}px)`;
    dockTop = top;
    // 记录为窗口比例（dock 中心 x = W/2 + left，归一化到 0~1）
    dockUserPos = { fx: (W / 2 + left) / W, fy: top / H };
  });
  const end = e => {
    if (!dragging) return;
    dragging = false;
    try { grip.releasePointerCapture(e.pointerId); } catch {}
    if (moved) saveDockUserPos();
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  grip.addEventListener('dblclick', e => {
    e.preventDefault(); e.stopPropagation();
    dockUserPos = null;
    saveDockUserPos();
    dock.style.transform = '';
    dockTop = -1;
    layoutDock(true);
  });
}

// ---- 拖动类互动（hintGesture 返回 'drag'）触发规划 ----
// 模型用 offset_x / offset_y 把指针位移映射为参数值：
//   offsetX = dx / offset_x，offsetY = -dy / offset_y（见 controller.move）
// 可触发动画的配置类型：
//   type 1：参数达到 num 附近并保持 time 秒（如阿尔萨斯 TouchIdle1：offset_x=25, num=10, time=0.1）
//   type 4：横/纵参数分别达到 num[0]/num[1] 附近并保持（如星灯堡 TouchDrag7）
//   type 2：本质是点击触发（带偏移只是参数跟手），拖拽不会触发 → 应按点击提示/执行
// 实测（aersasi_2）：「从这里拖动」提示点落在 TouchIdle1 时，要向右拖 187px 才进入触发区间并按住 0.1s，
// 普通拖拽根本够不到，于是拖动和「执行」（原先固定只拖 70px 且立刻抬起）都像没反应。
const DRAG_TARGET_PX = 80; // 真实拖拽时把「到目标值所需位移」压缩到约 80px，手感更可控
function dragPlans(areaId) {
  const out = [];
  const now = controller?.time || 0, idle = controller?.state?.idleIndex ?? 0;
  for (const s of controller?.states || []) {
    const c = s.config || {}, t = c.action_trigger || {};
    if (c.draw_able_name !== areaId) continue;
    if (s.flag || s.cooldown > now) continue;
    // 与 controller.fire/condition 相同的门槛：react_condition 的姿态限制、action_trigger_active.idle 指定姿态
    // （hintGesture 在 offset 分支提前 return 'drag'，会跳过这条 idle 限制，导致给出实际点不动的拖动提示）
    const rc = c.react_condition && typeof c.react_condition === 'object' ? c.react_condition : {};
    const idleOn = Array.isArray(rc.idle_on) ? rc.idle_on : [], idleOff = Array.isArray(rc.idle_off) ? rc.idle_off : [];
    if ((idleOn.length && !idleOn.includes(idle)) || idleOff.includes(idle)) continue;
    const step = (Array.isArray(t.action_list) && t.action_list[s.step - 1]) || t;
    const activeList = Array.isArray(c.action_trigger_active?.active_list) ? c.action_trigger_active.active_list : [];
    const active = (activeList[s.step - 1] && typeof activeList[s.step - 1] === 'object') ? activeList[s.step - 1] : (c.action_trigger_active && typeof c.action_trigger_active === 'object' ? c.action_trigger_active : {});
    if (typeof active.idle === 'number' && active.idle === idle && !active.repeat_flag && !active.repeatFlag) continue;
    const action = step.action ?? t.action;
    const num = step.num ?? t.num;
    const type = t.type;
    const ox = Number(c.offset_x) || 0, oy = Number(c.offset_y) || 0;
    if (!ox && !oy) continue;
    // 只有能真正解析到动作的配置才算可触发；纯参数区（action 为空）拖动不会播动画
    if (typeof action !== 'string' || !action || !controller.resolve(action)) continue;
    let dx = 0, dy = 0;
    const range = Array.isArray(c.range) ? c.range : null;
    const clamp = v => range ? Math.max(range[0], Math.min(range[1], v)) : v;
    if (type === 1 && Number.isFinite(num)) {
      const v = clamp(num);
      dx = ox ? v * ox : 0;
      dy = oy ? -v * oy : 0;
    } else if (type === 4 && Array.isArray(num)) {
      dx = ox && Number.isFinite(num[0]) ? clamp(num[0]) * ox : 0;
      dy = oy && Number.isFinite(num[1]) ? -clamp(num[1]) * oy : 0;
    } else continue;
    if (Math.abs(dx) < 12 && Math.abs(dy) < 12) continue;
    out.push({ type, action, dx, dy, hold: Math.max(0.12, Number(step.time ?? t.time) || 0) + 0.3 });
  }
  return out;
}
function hasClickTrigger(areaId) {
  const now = controller?.time || 0, idle = controller?.state?.idleIndex ?? 0;
  for (const s of controller?.states || []) {
    const c = s.config || {}, t = c.action_trigger || {};
    if (c.draw_able_name !== areaId) continue;
    if (s.flag || s.cooldown > now) continue;
    if (![2, 6, 9, 11, 15].includes(t.type)) continue;
    const rc = c.react_condition && typeof c.react_condition === 'object' ? c.react_condition : {};
    const idleOn = Array.isArray(rc.idle_on) ? rc.idle_on : [], idleOff = Array.isArray(rc.idle_off) ? rc.idle_off : [];
    if ((idleOn.length && !idleOn.includes(idle)) || idleOff.includes(idle)) continue;
    const activeList = Array.isArray(c.action_trigger_active?.active_list) ? c.action_trigger_active.active_list : [];
    const active = (activeList[s.step - 1] && typeof activeList[s.step - 1] === 'object') ? activeList[s.step - 1] : (c.action_trigger_active && typeof c.action_trigger_active === 'object' ? c.action_trigger_active : {});
    if (typeof active.idle === 'number' && active.idle === idle && !active.repeat_flag && !active.repeatFlag) continue;
    const action = t.action ?? t.action_list?.[s.step - 1]?.action;
    if (typeof action !== 'string' || !action || !controller.resolve(action)) continue;
    return true;
  }
  return false;
}
// 拖拽位移放大倍率：把到目标值的位移压缩到 DRAG_TARGET_PX 左右（只放大不缩小，倍率封顶 6）
function dragAmplify(areaIds) {
  let sx = 1, sy = 1;
  for (const id of areaIds || []) for (const p of dragPlans(id)) {
    const k = Math.min(6, Math.max(1, Math.max(Math.abs(p.dx), Math.abs(p.dy)) / DRAG_TARGET_PX));
    if (p.dx) sx = Math.max(sx, k);
    if (p.dy) sy = Math.max(sy, k);
  }
  return { sx, sy };
}
function dragHintLabel(plan) {
  const h = Math.abs(plan.dx) >= Math.abs(plan.dy) * 0.5 && plan.dx ? (plan.dx > 0 ? '向右' : '向左') : '';
  const v = Math.abs(plan.dy) >= Math.abs(plan.dx) * 0.5 && plan.dy ? (plan.dy > 0 ? '下' : '上') : '';
  const dir = h && v ? `${h}${v}方` : (h || `向${v}`);
  return `按住${dir}拖动`;
}
function hintLabelFor(point) {
  if (point.gesture === 'drag') {
    const p = dragPlans(point.id)[0];
    if (p) return dragHintLabel(p);
  }
  return HINT_LABELS[point.gesture] || '点这里';
}

function findHintPoint(area, gestures, art) {
  const vs = area.vertices;
  if (!vs.length) return null;
  const w = app.screen.width, h = app.screen.height;
  const xs = vs.map(p => p[0]), ys = vs.map(p => p[1]);
  let left = Math.max(7, Math.min(...xs)), right = Math.min(w - 7, Math.max(...xs));
  // 顶部 34px 是窗口拖动条，提示点避开它
  let top = Math.max(40, Math.min(...ys)), bottom = Math.min(h - 7, Math.max(...ys));
  if (art) {
    // 只取热区与可见美术画面的交集：热区整个落在画面外（如底部空白区的 TouchDrag7）→ 不给提示
    left = Math.max(left, art.minX + 2); right = Math.min(right, art.maxX - 2);
    top = Math.max(top, art.minY + 2); bottom = Math.min(bottom, art.maxY - 2);
  }
  if (right < left || bottom < top) return null;
  const gesture = gestures.get(area.id);
  // 拖拽型提示点需要留出足够的拖动空间：按放大后的目标位移检查终点仍在画布内，否则换个采样点
  let needX = 0, needY = 0;
  if (gesture === 'drag') {
    const plan = dragPlans(area.id)[0];
    if (plan) {
      const amp = dragAmplify([area.id]);
      needX = plan.dx / amp.sx;
      needY = plan.dy / amp.sy;
    }
  }
  const candidate = (x, y, enforceRoom) => {
    const hits = makeAdapter().hits(x, y);
    if (!hits.length) return null;
    // 同手势的最上层命中必须是该区域，否则视为被遮挡
    if (hits.find(id => gestures.get(id) === gesture) !== area.id) return null;
    if (enforceRoom && gesture === 'drag' && (needX || needY)) {
      const ex = x + needX, ey = y + needY;
      if (ex < 2 || ex > w - 2 || ey < 2 || ey > h - 2) return null;
    }
    return { id: area.id, x, y, gesture };
  };
  const scan = enforceRoom => {
    for (const u of HINT_SAMPLES) for (const v of HINT_SAMPLES) {
      const point = candidate(left + (right - left) * u, top + (bottom - top) * v, enforceRoom);
      if (point) return point;
    }
    const stride = Math.max(1, Math.ceil(vs.length / 24));
    for (let i = 0; i < vs.length; i += stride) {
      const a = vs[i], b = vs[(i + 1) % vs.length];
      const point = candidate((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, enforceRoom);
      if (point) return point;
    }
    return null;
  };
  // 优先选拖动终点落在画布内的点；找不到再退回不限空间的采样点（拖出窗口时由指针捕获接续）
  return scan(true) || (gesture === 'drag' ? scan(false) : null);
}

function hintSig() {
  const s = controller?.state || {};
  return [s.busy, s.motionPending, s.interactions, s.idleIndex, app?.screen.width, app?.screen.height].join('|');
}

// 候选枯竭自救：桌宠是被动观赏、没有手动切换姿态的入口。当当前姿态可互动区被点完
// （候选 0 或 1）且长时间无新互动时，主动切到下一个 idle 重播，让新的互动分支涌现，
// 避免停在"暂无可用提示 / 可互动 1/1"反复点同一处。参考查看器由用户手动换姿态，桌宠需自动。
function maybeRecoverPose(state, candidateCount) {
  if (state.busy || state.motionPending) return;
  // 从模型实际拥有的 idle 动画推导可用姿态（idle=0, idle2=2, idle5=5 ...）。
  // 不能用 react_condition.idle_on：多数角色（如阿尔萨斯）没配该字段，会算出空集合导致无限 +1。
  const poseSet = new Set([0]);
  for (const a of (catalog.animations || [])) {
    const name = typeof a === 'string' ? a : (a?.name || '');
    const m = /^idle([1-9]\d*)$/i.exec(name);
    if (m) poseSet.add(Number(m[1]));
  }
  const poses = [...poseSet].sort((a, b) => a - b);
  const exhausted = candidateCount <= 1;
  const idleSince = Date.now() - lastInteractAt > 7000;
  if (exhausted && idleSince) zeroCandidateTicks++;
  else zeroCandidateTicks = 0;
  if (zeroCandidateTicks >= 4) {
    // 切到当前姿态的下一个"确实存在动画"的姿态，环回第一个
    const pos = poses.indexOf(controller.state.idleIndex);
    const nextIdle = pos < 0 ? poses[0] : poses[(pos + 1) % poses.length];
    report({ level: 'hint-recover', from: controller.state.idleIndex, to: nextIdle, n: candidateCount, poses: poses.join(',') });
    controller.setIdle(nextIdle);
    controller.playIdle();
    lastInteractAt = Date.now();
    zeroCandidateTicks = 0;
  }
}

function updateHint() {
  if (!controller || !live) return;
  if (!hintsEnabled) {
    hintMarker.hidden = true;
    hintNav.hidden = true;
    return;
  }
  const state = controller.state || {};
  if (state.busy || state.motionPending) {
    hintMarker.hidden = true;
    hintNav.hidden = false;
    nextBtn.disabled = true;
    execBtn.disabled = true;
    const msg = state.motionPending ? '正在准备动作…' : '动作播放中，结束后继续互动';
    if (hintCount.textContent !== msg) hintCount.textContent = msg;
    return;
  }
  const sig = hintSig();
  // 每次 tick 都完整重算候选：区域动作后有 4s cooldown、idle 会切换、gesture 随参数变化，
  // 这些都不一定反映在 sig 里。之前用 hintSig 早退优化会导致 cooldown 到期后候选停在旧值，
  // 反复点同一处或卡在"暂无可用提示"。15 个区域每秒重算一次开销可忽略。
  lastHintSig = sig;
  hintManual = false;

  const source = catalog.interaction.hitAreas;
  const regions = new Map(makeAdapter().polygons().map(a => [a.id, a]));
  // 对齐参考：完全信任 controller.hintGesture 的判定（内部已做 resolve/allowedAction 检查）。
  // 之前额外叠加 areaHasAction 二次过滤，会误删部分可互动区（如多步 action_list / 基础触碰区），
  // 导致某些姿态下候选被裁到 0 而卡住。
  const gestures = new Map();
  for (const area of source) {
    let g = controller.hintGesture(area.id);
    if (!g) continue;
    // 带偏移的拖拽配置若没有可触发的拖拽动作：实为点击型（type 2 等）就按点击提示，纯参数区则不给提示
    if (g === 'drag' && !dragPlans(area.id).length) {
      if (hasClickTrigger(area.id)) g = 'tap'; else continue;
    }
    gestures.set(area.id, g);
  }
  const candidates = [];
  const art = artBounds();
  for (let i = 0; i < source.length; i++) {
    const area = regions.get(source[i].id);
    if (!area || !gestures.get(area.id)) continue;
    const point = findHintPoint(area, gestures, art);
    if (point) candidates.push({ ...point, index: i });
  }
  hintCandidates = candidates;
  const cKey = candidates.map(c => c.id).join(',');
  if (cKey !== lastCandidatesKey) {
    lastCandidatesKey = cKey;
    report({ level: 'candidates', n: candidates.length, ids: candidates.map(c => c.id + ':' + gestures.get(c.id)) });
  }
  if (!candidates.length) {
    hintMarker.hidden = true;
    hintNav.hidden = false;
    nextBtn.disabled = true;
    execBtn.disabled = true;
    if (hintCount.textContent !== '当前画面暂无可用提示') hintCount.textContent = '当前画面暂无可用提示';
    maybeRecoverPose(state, 0);
    return;
  }
  maybeRecoverPose(state, candidates.length);
  nextBtn.disabled = false;
  execBtn.disabled = false;
  // 对齐参考：真实互动发生后强制推进到下一处，避免反复点同一区域
  if (state.interactions !== hintInteractionCount) {
    hintInteractionCount = state.interactions;
    hintAdvance = true;
    lastInteractAt = Date.now();
  }
  const current = source.findIndex(a => a.id === hintAreaId);
  let pick = hintAdvance ? -1 : candidates.findIndex(p => p.id === hintAreaId);
  if (pick < 0) pick = candidates.findIndex(p => p.index > current);
  if (pick < 0) pick = 0;
  // 自动轮换：按全局访问次数均衡，保证每个互动分支都被触发过。
  // 注意不能用姿态 key：动作结束后 idle 常复位，姿态计数随之清零，会导致反复选同一区。
  if (!hintManual && (hintAdvance || !candidates.some(p => p.id === hintAreaId))) {
    const visits = candidates.map(p => hintVisits.get(p.id) || 0);
    const least = Math.min(...visits);
    for (let offset = 0; offset < candidates.length; offset++) {
      const idx = (pick + offset) % candidates.length;
      if (visits[idx] === least) { pick = idx; break; }
    }
  }
  hintManual = false;
  hintAdvance = false;
  const point = candidates[pick];
  hintAreaId = point.id;
  hintVisits.set(point.id, (hintVisits.get(point.id) || 0) + 1);
  hintMarker.hidden = false;
  hintNav.hidden = false; // 正常提示路径也要确保导航栏可见
  hintText.textContent = hintLabelFor(point);
  hintMarker.style.left = point.x + 'px';
  hintMarker.style.top = point.y + 'px';
  hintCount.textContent = `可互动 ${pick + 1} / ${candidates.length}`;
}

// 模拟执行当前提示点的互动：点一下 / 长按 / 拖动（复现真实指针时序）
let executing = false;
function executeHint() {
  if (executing || !controller || !live) return;
  const point = hintCandidates.find(p => p.id === hintAreaId) || hintCandidates[0];
  if (!point) { showHint('当前没有可执行的互动点'); return; }
  // 执行方式已固定为「按提示执行」：直接使用当前提示点对应手势
  const gesture = point.gesture || 'tap';
  const hits = makeAdapter().hits(point.x, point.y);
  if (!hits.length) { showHint('该位置暂不可互动，试试「下一处」'); return; }
  const world = { x: look.x, y: look.y };
  executing = true;
  report({ level: 'exec', gesture, area: point.id });
  if (gesture === 'hold') {
    // 长按：轮询等待触发（type-3 触发需要按住超过 action_list 的 time 阈值，且受帧率影响），
    // 触发后（busy）再留 600ms 让动作起播，然后以 heldSeconds>0.5 抬起避免误判为点击。
    controller.start(hits, point.x, point.y, world);
    const beganAt = Date.now();
    const pollHold = () => {
      if (controller.state.busy) {
        setTimeout(() => {
          controller.end(point.x, point.y, false, hits, 2.5);
          executing = false;
        }, 600);
        return;
      }
      if (Date.now() - beganAt > 4000) { // 兜底：区域无长按触发，直接抬起
        controller.end(point.x, point.y, false, hits, 2.5);
        executing = false;
        return;
      }
      setTimeout(pollHold, 150);
    };
    setTimeout(pollHold, 600);
  } else if (gesture === 'drag') {
    // 拖动：按模型配置推导到目标值所需的位移（offset_x/offset_y 换算），分步划到位后保持按住，
    // 让 type 1/4 的 dwell 计时达到 time 阈值再抬起。原先固定只拖 70px 且 90ms 后就抬手，
    // 既到不了触发阈值（如 TouchIdle1 需 187px）也不满足按住时间，所以点「执行」毫无反应。
    const plan = dragPlans(point.id)[0];
    const dx = plan ? plan.dx : 70, dy = plan ? plan.dy : 26;
    const holdMs = Math.round((plan ? plan.hold : 0.45) * 1000);
    const steps = 8, stepMs = 35, settleMs = 120; // 到位后先等参数平滑到目标值
    controller.start(hits, point.x, point.y, world);
    let i = 0;
    const step = () => {
      i++;
      const t = i / steps;
      controller.move(point.x + dx * t, point.y + dy * t, world);
      if (i < steps) { setTimeout(step, stepMs); return; }
      setTimeout(() => {
        controller.move(point.x + dx, point.y + dy, world);
        setTimeout(() => {
          controller.end(point.x + dx, point.y + dy, false, hits, (steps * stepMs + settleMs + holdMs) / 1000);
          executing = false;
          if (!plan) showHint('已模拟拖动 · 该区域为参数区，无动画反馈');
        }, settleMs + holdMs);
      }, stepMs);
    };
    setTimeout(step, stepMs);
  } else {
    // 点一下：按下后立即抬起（elapsed<0.5 且位移<12 判定为 click）
    controller.start(hits, point.x, point.y, world);
    controller.end(point.x, point.y, false, hits, 0.08);
    executing = false;
  }
  showHint('已执行：' + (HINT_LABELS[gesture] || gesture));
  // 强制推进到下一处；lastHintSig 清空确保下一轮 updateHint 立即重算候选。
  hintAdvance = true;
  lastHintSig = '';
  // 动作可能持续数秒，busy 期间 updateHint 会早退；用多次延迟刷新覆盖整个动作周期，
  // 避免动作结束后停在旧候选或"暂无可用提示"。
  [900, 1800, 3000].forEach(ms => setTimeout(() => { lastHintSig = ''; updateHint(); }, ms));
}

// ---- login 动画黑底过滤 ----
// 部分角色（如阿尔萨斯）的 login 动作会拉出一块覆盖全屏的纯黑底图（贴图中一小块纯黑被拉伸铺满画面），
// 播放时看起来像"好大的黑色框"。login 播放期间把满足「覆盖大半画布 + 贴图为纯黑」的图层强制透明，
// 结束后恢复正常渲染。
function installLoginOverlayHook() {
  try {
    const renderer = internal?.renderer;
    if (!renderer || renderer.__petOverlayHooked) return;
    const proto = Object.getPrototypeOf(renderer);
    const orig = proto?.doDrawModel;
    if (typeof orig !== 'function') return;
    renderer.doDrawModel = function () {
      if (!loginActive && !backdropHideDrawables.size) return orig.call(this);
      const d = internal.coreModel.getModel().drawables;
      const hide = new Set(backdropHideDrawables);
      if (loginActive) for (const i of loginHideDrawables) hide.add(i);
      if (!hide.size) return orig.call(this);
      const saved = [];
      for (const i of hide) {
        if (i < d.count) { saved.push([i, d.opacities[i]]); d.opacities[i] = 0; }
      }
      try { return orig.call(this); } finally { for (const [i, v] of saved) d.opacities[i] = v; }
    };
    renderer.__petOverlayHooked = true;
  } catch {}
}

// 识别并返回需要隐藏的纯色背景填充板 drawable 下标。
// 判定：非热区、当前可见、四边形、屏幕包围盒覆盖大半画布（宽/高 ≥ 80% 或面积 ≥ 25%），
// 且贴图对应区域颜色均匀、完全不透明；同一部件内所有可见非热区图层都满足时才隐藏整个部件。
function detectBackdropDrawables() {
  const res = new Set();
  try {
    const d = internal?.coreModel?.getModel?.()?.drawables;
    if (!d || !app || !live) return res;
    const W = app.screen.width, H = app.screen.height;
    if (!W || !H) return res;
    const hot = new Set(hotspots.map(h => h.index));
    const cv = document.createElement('canvas');
    cv.width = cv.height = 8;
    const c2 = cv.getContext('2d', { willReadFrequently: true });
    const p = new PIXI.Point();
    const partFlags = new Map();
    for (let i = 0; i < d.count; i++) {
      if (hot.has(i)) continue;
      const op = d.opacities ? d.opacities[i] : 1;
      if (op < 0.5) continue;
      const part = d.parentPartIndices ? d.parentPartIndices[i] : -1;
      if (part < 0) continue;
      const uv = d.vertexUvs?.[i];
      let vp; try { vp = internal.getDrawableVertices(i); } catch { vp = null; }
      let matte = false;
      if (uv && uv.length === 8 && vp && vp.length === 8) {
        let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
        for (let j = 0; j < 8; j += 2) {
          p.set(vp[j], vp[j + 1]);
          internal.localTransform.apply(p, p);
          live.worldTransform.apply(p, p);
          if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
          if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
        }
        const w = maxX - minX, h = maxY - minY;
        if (w >= W * 0.8 || h >= H * 0.8 || w * h >= W * H * 0.25) {
          let u0 = 1, u1 = 0, v0 = 1, v1 = 0;
          for (let j = 0; j < 8; j += 2) {
            const u = uv[j], v = uv[j + 1];
            if (u < u0) u0 = u; if (u > u1) u1 = u;
            if (v < v0) v0 = v; if (v > v1) v1 = v;
          }
          const texIdx = d.textureIndices ? d.textureIndices[i] : 0;
          const src = live.textures?.[texIdx]?.baseTexture?.resource?.source;
          const iw = src && (src.width || src.naturalWidth), ih = src && (src.height || src.naturalHeight);
          if (iw && ih && u1 > u0 && v1 > v0) {
            try {
              // Cubism 贴图 V 轴向上，canvas 像素 Y 轴向下；取 UV 区域内部 80% 避免边缘串色
              const sx = Math.max(0, Math.floor((u0 + (u1 - u0) * 0.1) * iw));
              const sy = Math.max(0, Math.floor((1 - v1 + (v1 - v0) * 0.1) * ih));
              const sw = Math.max(1, Math.min(iw - sx, Math.floor((u1 - u0) * 0.8 * iw)));
              const sh = Math.max(1, Math.min(ih - sy, Math.floor((v1 - v0) * 0.8 * ih)));
              c2.clearRect(0, 0, 8, 8);
              c2.drawImage(src, sx, sy, sw, sh, 0, 0, 8, 8);
              const px = c2.getImageData(0, 0, 8, 8).data;
              let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0, minA = 255;
              for (let k = 0; k < px.length; k += 4) {
                const r = px[k], g = px[k + 1], b = px[k + 2], a = px[k + 3];
                if (r < minR) minR = r; if (r > maxR) maxR = r;
                if (g < minG) minG = g; if (g > maxG) maxG = g;
                if (b < minB) minB = b; if (b > maxB) maxB = b;
                if (a < minA) minA = a;
              }
              if (minA >= 230 && maxR - minR <= 40 && maxG - minG <= 40 && maxB - minB <= 40) matte = true;
            } catch {}
          }
        }
      }
      const arr = partFlags.get(part) || [];
      arr.push(matte);
      partFlags.set(part, arr);
    }
    for (const [part, flags] of partFlags) {
      if (flags.length && flags.every(Boolean)) {
        for (let i = 0; i < d.count; i++) {
          if (d.parentPartIndices?.[i] === part && !hot.has(i)) res.add(i);
        }
      }
    }
  } catch {}
  return res;
}

// 检测「超大纯色蒙层」：部分场景型模型（如 anninvwang_2「隐秘之拥的呼唤」）在 moc3 顶层
// 放了数个覆盖超大面积的纯黑 ArtMesh（实测顶点坐标达 ±85000，约为声明画布 naturalW=8000 的 20 倍）。
// 它们既在透明窗口里显示为大块黑底，又把 artBounds 撑大约 20 倍，导致 fit 误判为「场景型超宽模型」
// 而把整个角色（含人物本体）缩到 0.006 倍、变成画布中央的针尖。
// 判据（两条同时满足，足够严格，不会误伤正常人物部件）：
//   1) 模型坐标下顶点跨度 > 2 × naturalW（正常人物部件一般 < 2×naturalW 且贴图有色彩）；
//   2) 该 drawable 贴图 UV 区域取样近乎纯色黑（RGB 均值 < 30 且最大值 < 60）。
// 命中项并入 backdropHideDrawables：渲染时隐藏黑底，artBounds 也排除它们，fit 便能按人物本体正确校正。
function detectOversizedMatte() {
  const res = new Set();
  try {
    const d = internal?.coreModel?.getModel?.()?.drawables;
    if (!d || !live || !naturalW) return res;
    const hot = new Set(hotspots.map(h => h.index));
    const cv = document.createElement('canvas'); cv.width = cv.height = 8;
    const c2 = cv.getContext('2d', { willReadFrequently: true });
    const huge = naturalW * 2;
    const p = new PIXI.Point();
    for (let i = 0; i < d.count; i++) {
      if (hot.has(i)) continue;
      const op = d.opacities ? d.opacities[i] : 1;
      if (op < 0.5) continue;
      const uv = d.vertexUvs?.[i];
      if (!uv || uv.length < 8) continue;
      let vp; try { vp = internal.getDrawableVertices(i); } catch { continue; }
      if (!vp || vp.length < 8) continue;
      let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
      for (let j = 0; j < vp.length; j += 2) {
        p.set(vp[j], vp[j + 1]);
        if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
      }
      if (Math.max(maxX - minX, maxY - minY) <= huge) continue;
      let u0 = 1, u1 = 0, v0 = 1, v1 = 0;
      for (let j = 0; j < uv.length; j += 2) {
        const u = uv[j], v = uv[j + 1];
        if (u < u0) u0 = u; if (u > u1) u1 = u;
        if (v < v0) v0 = v; if (v > v1) v1 = v;
      }
      const texIdx = d.textureIndices ? d.textureIndices[i] : 0;
      const src = live.textures?.[texIdx]?.baseTexture?.resource?.source;
      const iw = src && (src.width || src.naturalWidth), ih = src && (src.height || src.naturalHeight);
      if (!iw || !ih || u1 <= u0 || v1 <= v0) continue;
      try {
        const sx = Math.max(0, Math.floor(u0 * iw)), sy = Math.max(0, Math.floor((1 - v1) * ih));
        const sw = Math.max(1, Math.min(iw - sx, Math.floor((u1 - u0) * iw))), sh = Math.max(1, Math.min(ih - sy, Math.floor((v1 - v0) * ih)));
        c2.clearRect(0, 0, 8, 8);
        c2.drawImage(src, sx, sy, sw, sh, 0, 0, 8, 8);
        const px = c2.getImageData(0, 0, 8, 8).data;
        let sum = 0, maxc = 0;
        for (let k = 0; k < px.length; k += 4) {
          const r = px[k], g = px[k + 1], b = px[k + 2];
          sum += (r + g + b) / 3;
          if (r > maxc) maxc = r; if (g > maxc) maxc = g; if (b > maxc) maxc = b;
        }
        const avg = sum / (px.length / 4);
        if (avg < 30 && maxc < 60) res.add(i);
      } catch {}
    }
  } catch {}
  return res;
}

// 隐藏「脱离人物本体、散落在画布四周的大块部件」——按 drawable id 精确特调，零误伤。
// anninvwang_2「隐秘之拥的呼唤」：除巨型黑底外，还有几块紫色触手/船帆飘在人物两侧，
// 像孤立碎片。CDP 实测其模型坐标顶点跨度为 11252/7149/3110/2093/1672，
// 而人物本体部件均 < 1240，据此锁定下面 5 个 ArtMesh。
// 用 id 白名单而非通用跨度阈值：避免误伤场景型角色的正常大部件。
const DETACHED_PART_IDS = {
  anninvwang_2: ['ArtMesh510', 'ArtMesh487', 'ArtMesh5', 'ArtMesh9', 'ArtMesh8'],
};

// 从美术包围盒采样中排除的图层（仍正常渲染）：这类图层常驻可见但远离主体（实测 xinzexi_3
// 的 ArtMesh205/206 顶点在 x≈-2万，而主体约 ±8000），会把 artBounds 撑大数倍，
// 使 fit 误判为超宽场景并把整个模型缩成针尖、提示点也落到画布空白处。
// 影响 artBounds 的所有用途（fit / 提示点 / dock 贴紧），零误伤其他模型。
const ART_EXCLUDE_IDS = {
  xinzexi_3: ['ArtMesh205', 'ArtMesh206'],
  // 信浓·轰鸣的银轮：一批散落特效/装饰图层坐标远超主体（x 达 ±1.5万、y 达 1.2万，
  // 主体约 ±7000），把 artBounds 撑到 naturalW 的 3.8 倍，触发误缩放成小图。
  xinnong_3: ['ArtMesh255', 'ArtMesh256', 'ArtMesh78', 'ArtMesh79', 'ArtMesh80', 'ArtMesh283',
    'case*'], // case* 是散布四周的点状彩带特效（宽仅数 px），同样会撑大包围盒
};
let artExcludeIdx = new Set();
function updateArtExclude() {
  artExcludeIdx = new Set();
  const ids = ART_EXCLUDE_IDS[MODEL_ID];
  if (!ids || !internal?.coreModel?.getModel?.()?.drawables?.ids) return;
  const exact = new Set(ids.filter(s => !s.endsWith('*')));
  const prefixes = ids.filter(s => s.endsWith('*')).map(s => s.slice(0, -1));
  const d = internal.coreModel.getModel().drawables;
  for (let i = 0; i < d.count; i++) {
    const name = d.ids[i] || '';
    if (exact.has(name) || prefixes.some(p => name.startsWith(p))) artExcludeIdx.add(i);
  }
}
function detectDetachedParts() {
  const res = new Set();
  const ids = DETACHED_PART_IDS[MODEL_ID];
  if (!ids) return res;
  try {
    const d = internal?.coreModel?.getModel?.()?.drawables;
    if (!d || !d.ids) return res;
    const want = new Set(ids);
    const hot = new Set(hotspots.map(h => h.index));
    for (let i = 0; i < d.count; i++) {
      if (hot.has(i)) continue;
      if (want.has(d.ids[i])) res.add(i);
    }
  } catch {}
  return res;
}

async function detectBlackOverlayDrawables() {
  const d = internal?.coreModel?.getModel?.()?.drawables;
  if (!d || !app || !live) return [];
  const W = app.screen.width, H = app.screen.height;
  if (!W || !H) return [];
  const canvases = new Map();
  const getSampler = async texIdx => {
    if (canvases.has(texIdx)) return canvases.get(texIdx);
    const url = modelTextures[texIdx];
    let ctx = null;
    if (url) {
      try {
        const img = new Image();
        img.src = url;
        await img.decode().catch(() => {});
        const iw = img.naturalWidth || img.width, ih = img.naturalHeight || img.height;
        if (iw && ih) {
          const cv = document.createElement('canvas');
          cv.width = iw; cv.height = ih;
          ctx = cv.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0);
        }
      } catch {}
    }
    canvases.set(texIdx, ctx);
    return ctx;
  };
  // 顶部区域采样点：login 开场时黑底框通常从画面上方拉出/铺开
  const pts = [];
  for (const fy of [0.03, 0.08, 0.15]) for (const fx of [0.15, 0.5, 0.85]) pts.push([W * fx, H * fy]);
  const inPoly = (x, y, vs) => {
    let inside = false;
    for (let a = 0, b = vs.length - 2; a < vs.length; b = a, a += 2) {
      const xi = vs[a], yi = vs[a + 1], xj = vs[b], yj = vs[b + 1];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  };
  // 每个 drawable 的屏幕坐标顶点 & 包围盒（用于点命中判定和遮挡排序）
  const polys = [];
  for (let i = 0; i < d.count; i++) {
    let vp; try { vp = internal.getDrawableVertices(i); } catch { continue; }
    if (!vp || !vp.length) continue;
    const sp = new Float64Array(vp.length);
    let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    for (let j = 0; j < vp.length; j += 2) {
      const p = new PIXI.Point(vp[j], vp[j + 1]);
      internal.localTransform.apply(p, p);
      live.worldTransform.apply(p, p);
      sp[j] = p.x; sp[j + 1] = p.y;
      if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
    }
    polys.push({ i, sp, minX, maxX, minY, maxY, ro: d.renderOrders[i] });
  }
  // 统计顶部每个采样点上"最上层"（renderOrder 最大）的图层
  const topHits = new Map();
  for (const [x, y] of pts) {
    let best = null;
    for (const p of polys) {
      if (x < p.minX || x > p.maxX || y < p.minY || y > p.maxY) continue;
      if (!inPoly(x, y, p.sp)) continue;
      if (!best || p.ro > best.ro) best = p;
    }
    if (best) topHits.set(best.i, (topHits.get(best.i) || 0) + 1);
  }
  const found = [];
  for (const [i, hits] of topHits) {
    if (hits < pts.length * 0.4) continue; // 必须在多数顶部采样点上都是最上层
    const uv = d.vertexUvs[i];
    if (!uv || !uv.length) continue;
    let uMin = 1, uMax = 0, vMin = 1, vMax = 0;
    for (let j = 0; j < uv.length; j += 2) {
      uMin = Math.min(uMin, uv[j]); uMax = Math.max(uMax, uv[j]);
      vMin = Math.min(vMin, uv[j + 1]); vMax = Math.max(vMax, uv[j + 1]);
    }
    const ctx = await getSampler(d.textureIndices[i]);
    if (!ctx) continue;
    const cw = ctx.canvas.width, ch = ctx.canvas.height;
    let sr = 0, sg = 0, sb = 0, n = 0;
    for (const su of [0.2, 0.5, 0.8]) for (const sv of [0.2, 0.5, 0.8]) {
      const u = (uMin + (uMax - uMin) * su) * cw, v = (vMin + (vMax - vMin) * sv) * ch;
      const x = Math.max(0, Math.min(cw - 1, Math.floor(u))), y = Math.max(0, Math.min(ch - 1, Math.floor(v)));
      const px = ctx.getImageData(x, y, 1, 1).data;
      sr += px[0]; sg += px[1]; sb += px[2]; n++;
    }
    const avgL = n ? (sr + sg + sb) / (3 * n) : 255;
    // 贴图整体接近纯黑 → 判定为"黑色框"底图
    if (avgL < 45) found.push(i);
  }
  return found;
}

async function ensureLoginOverlayFilter() {
  installLoginOverlayHook();
  if (loginBlackCache) {
    if (loginActive) loginHideDrawables = new Set(loginBlackCache);
    return;
  }
  // login 开场时黑底层可能还在画面外/尚未铺开，多次采样直到找到（或动画结束）
  for (let attempt = 0; attempt < 7 && loginActive; attempt++) {
    const idx = await detectBlackOverlayDrawables();
    if (idx.length) {
      loginBlackCache = idx;
      const ids = internal?.coreModel?.getModel?.()?.drawables?.ids || [];
      report({ level: 'login-overlay-detect', n: idx.length, ids: idx.map(i => ids[i]).join(',') });
      if (loginActive) loginHideDrawables = new Set(idx);
      return;
    }
    await new Promise(r => setTimeout(r, 450));
  }
}

// 把模型参数恢复为默认值：login / touch_drag 等表演动作会改写大量参数（翅膀/特效层的位置、
// 暗幕透明度等），而 idle 不含这些参数曲线，播完后会残留，表现为新图层一直挡在角色前面。
// quiet=true 时静默恢复（每次动作结束的例行清理，不刷日志）。
function resetModelParameters(quiet = false) {
  try {
    const core = internal?.coreModel;
    const params = core?.getModel?.()?.parameters;
    if (!core || !params?.ids?.length) return;
    const defaults = params.defaultValues || [];
    let reset = 0;
    for (let i = 0; i < params.ids.length; i++) {
      const v = defaults[i];
      if (!Number.isFinite(v)) continue;
      try {
        if (typeof core.setParameterValueById === 'function') core.setParameterValueById(params.ids[i], v, 1);
        else params.values[i] = v;
        reset++;
      } catch { params.values[i] = v; }
    }
    if (!quiet) report({ level: 'params-reset', n: reset });
  } catch (e) {
    if (!quiet) report({ level: 'params-reset-error', msg: String(e?.message || e) });
  }
}

// 动作结束回 idle 后，把动作曲线残留的参数恢复默认值。
// 典型问题：aersasi_2「盛夏的圣迹」的 touch_drag2~5 会把纯黑半透明暗幕 ArtMesh4 的参数拉满，
// 但 idle 动作不含该参数曲线，播完后暗幕常驻，叠加 fit 误缩就变成满屏大黑边。
let actionCleanupTimers = [];
function clearActionCleanup() {
  for (const t of actionCleanupTimers) clearTimeout(t);
  actionCleanupTimers = [];
}
function scheduleActionCleanup() {
  clearActionCleanup();
  // 分批恢复：尾帧淡出期间动作库可能还在回写参数，每次都要确认已处于 idle 且没有新动作
  actionCleanupTimers = [0, 350, 800, 1500].map(ms => setTimeout(() => {
    if (!controller || controller.state.busy || controller.state.action !== 'idle') return;
    resetModelParameters(true);
  }, ms));
}

// 重置互动：清空全部区域状态/冷却/访问次数，回到最初可互动状态，并播放 login 动画
function resetInteraction() {
  if (!controller || !live) return;
  executing = false;
  hintVisits = new Map();
  hintAreaId = null;
  hintManual = false;
  hintAdvance = false;
  lastHintSig = '';
  lastCandidatesKey = '';
  zeroCandidateTicks = 0;
  lastInteractAt = Date.now();
  controller.reset();
  hintInteractionCount = controller.state.interactions;
  // login 播放期间过滤覆盖画布的纯黑底图（黑框）；延迟到动画展开后再检测，此时黑底层才铺满画面
  loginActive = true;
  loginHideDrawables = new Set();
  clearTimeout(loginClearTimer);
  loginClearTimer = setTimeout(() => { loginActive = false; loginHideDrawables = new Set(); }, 40000); // 兜底：被打断也要恢复
  setTimeout(ensureLoginOverlayFilter, 600);
  const played = controller.action('login', {
    force: true,
    onComplete: () => {
      controller.playIdle();
      // login 播完时翅膀/特效等参数会停在展开姿态，而 idle 不含这些参数曲线，画面会被残留图层挡住。
      // 淡出尾帧在结束后几百毫秒内仍会回写参数，即时重置会被覆盖，因此分批延迟恢复默认姿态。
      [0, 350, 800, 1500].forEach((ms, idx, arr) => setTimeout(() => {
        if (idx === arr.length - 1) { loginActive = false; loginHideDrawables = new Set(); clearTimeout(loginClearTimer); }
        if (!controller || controller.state.action !== 'idle' || controller.state.busy) return; // 已被新动作打断则跳过
        resetModelParameters();
      }, ms));
      lastHintSig = '';
      updateHint();
    },
  });
  report({ level: 'hint-reset', login: !!played });
  showHint(played ? '已重置 · 播放登录动画' : '已重置互动');
  [600, 1500, 3000].forEach(ms => setTimeout(() => { lastHintSig = ''; updateHint(); }, ms));
}

function bindHintUI() {
  nextBtn.addEventListener('click', () => {
    if (!hintCandidates.length) return;
    hintManual = true;
    const cur = hintCandidates.findIndex(p => p.id === hintAreaId);
    const next = (cur + 1) % hintCandidates.length;
    const point = hintCandidates[next];
    hintAreaId = point.id;
    hintVisits.set(point.id, (hintVisits.get(point.id) || 0) + 1);
    hintAdvance = false;
    hintMarker.hidden = false;
    hintText.textContent = hintLabelFor(point);
    hintMarker.style.left = point.x + 'px';
    hintMarker.style.top = point.y + 'px';
    hintCount.textContent = `可互动 ${next + 1} / ${hintCandidates.length}`;
    // 避免自动轮换立即覆盖手动选择
    hintManual = true;
    nextBtn.disabled = false;
  });
  execBtn.addEventListener('click', executeHint);
  resetBtn.addEventListener('click', resetInteraction);
  window.petAPI?.onCommand?.(cmd => {
    if (cmd?.type === 'hints') {
      hintsEnabled = !!cmd.on;
      try { localStorage.setItem('petHints', hintsEnabled ? '1' : '0'); } catch {}
      lastHintSig = '';
      updateHint();
      layoutDock(true);
    }
    if (cmd?.type === 'subtitle') {
      subtitleVisible = !!cmd.on;
      try { localStorage.setItem('petSubtitle', subtitleVisible ? '1' : '0'); } catch {}
      if (!subtitleVisible) hint.classList.remove('show'); // 立即隐藏正在显示的台词
    }
    if (cmd?.type === 'hi-res') {
      const next = !!cmd.on;
      if (next !== hiRes) {
        hiRes = next;
        report({ level: 'hi-res', on: hiRes, res: targetResolution() });
        fit(); // 应用新 resolution 并重算 canvas buffer（模型/提示位置不变）
      }
    }
    if (cmd?.type === 'switch-model' && cmd.id && cmd.id !== MODEL_ID) {
      loadModel(cmd.id); // 托盘切换角色：热重载模型，不重建窗口/事件绑定
    }
  });
  setInterval(() => { updateHint(); layoutDock(); }, 1200);
}

// ---- 透明区域鼠标穿透 ----
// 窗口是整块正方形（模型四周有大片透明空白），不处理会把下方其他程序的点击也拦掉。
// 主进程让窗口默认忽略鼠标事件并转发 mousemove；这里在每帧渲染完成后读 1px 像素，
// 判断指针是否落在可见模型或可操作 UI 上：是则恢复可点击，否则保持穿透。
// 鼠标按下/拖动窗口期间强制保持可点击，避免拖动中断。
const ALPHA_HIT = 20; // 可见阈值（0~255），过滤几乎全透明的残留/特效边缘
let mouseLock = false;
let ptr = { x: -1, y: -1, inside: false };
let lastNeedMouse = null;
let hitDirty = true;
let lastHitSample = 0;
const alphaBuf = new Uint8Array(4);

function overlayInteractiveAt(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el || el === stage || el === app?.view || el === document.body || el === document.documentElement) return false;
  // 顶部拖动条是透明区域：不因它把整条空白带变成可点击；模型可见处下方仍能通过像素检测保持可拖
  if (el.id === 'dragbar') return false;
  return true;
}
function sampleAlphaAt(x, y) {
  const gl = app?.renderer?.gl;
  if (!gl) return false;
  const W = app.renderer.width, H = app.renderer.height;
  const res = app.renderer.resolution || 1;
  // x/y 是 CSS 逻辑坐标，readPixels 用的是 buffer 像素，需乘渲染倍率
  const px = Math.floor(x * res), py = Math.floor(y * res);
  if (px < 0 || py < 0 || px >= W || py >= H) return false;
  try {
    // WebGL 帧缓冲原点在左下角，需翻转 y
    gl.readPixels(px, H - 1 - py, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, alphaBuf);
    return alphaBuf[3] > ALPHA_HIT;
  } catch { return false; }
}
function applyMouseMode() {
  let need = true;
  if (!mouseLock) {
    if (!ptr.inside) need = false;
    else if (overlayInteractiveAt(ptr.x, ptr.y)) need = true;
    else need = sampleAlphaAt(ptr.x, ptr.y);
  }
  if (need === lastNeedMouse) return;
  lastNeedMouse = need;
  try { window.petAPI?.setIgnoreMouse?.(!need); } catch {}
}
function postRenderSample() {
  if (destroyed || !app) return;
  const now = performance.now();
  const elapsed = now - lastHitSample;
  if (elapsed < 40) return; // 最快 25Hz，避免高频移动时每帧同步读像素
  if (!hitDirty && elapsed < 120) return;
  lastHitSample = now;
  hitDirty = false;
  applyMouseMode();
}
function bindClickThrough() {
  window.addEventListener('mousemove', e => {
    ptr.x = e.clientX; ptr.y = e.clientY;
    ptr.inside = ptr.x >= 0 && ptr.y >= 0 && ptr.x < window.innerWidth && ptr.y < window.innerHeight;
    hitDirty = true;
  }, true);
  document.addEventListener('mouseleave', () => { ptr.inside = false; hitDirty = true; });
  const lock = () => { mouseLock = true; hitDirty = true; };
  const unlock = () => { if (mouseLock) { mouseLock = false; hitDirty = true; } };
  window.addEventListener('pointerdown', lock, true);
  window.addEventListener('pointerup', unlock, true);
  window.addEventListener('pointercancel', unlock, true);
  window.addEventListener('mouseup', unlock, true);
  window.addEventListener('blur', () => { mouseLock = false; hitDirty = true; });
  // 每帧渲染完成后采样：此时 WebGL 帧缓冲内容有效（帧提交后会被清空）
  const renderer = app.renderer;
  const origRender = renderer.render.bind(renderer);
  renderer.render = (...args) => { origRender(...args); postRenderSample(); };
}

// ---- 窗口移动（Ctrl+左键 / 右键拖动，不影响互动）----
// 注意：必须用 screenX/screenY（屏幕全局坐标）。若用 clientX（窗口内坐标），
// 窗口移动会改变相对坐标，形成反馈回路导致抖动。
function startWindowMove(view, e) {
  let lastX = e.screenX, lastY = e.screenY;
  const move = ev => {
    window.petAPI?.drag(ev.screenX - lastX, ev.screenY - lastY);
    lastX = ev.screenX; lastY = ev.screenY;
  };
  const up = () => {
    view.removeEventListener('pointermove', move);
    view.removeEventListener('pointerup', up);
    view.removeEventListener('pointercancel', up);
  };
  view.setPointerCapture(e.pointerId);
  view.addEventListener('pointermove', move);
  view.addEventListener('pointerup', up);
  view.addEventListener('pointercancel', up);
}

function bindInteraction() {
  const view = app.view;
  let pointer = null;
  // 拖动型互动加速：把 offset 很大的拖拽配置压缩到约 DRAG_TARGET_PX 的指针位移，普通拖拽也能触发；
  // 位移 < 6px 时保持原始坐标，避免影响点击/热区判定。
  // (ox, oy) 是真实按下位置，(sx, sy) 是交给 controller 的起始坐标（按在提示标记上时会吸附到提示点）。
  const dragPoint = (ptr, p) => {
    const dx = p.x - ptr.ox, dy = p.y - ptr.oy;
    if (!ptr.amp || (ptr.amp.sx === 1 && ptr.amp.sy === 1) || Math.hypot(dx, dy) < 6) return { x: ptr.sx + dx, y: ptr.sy + dy };
    const { sx, sy } = ptr.amp;
    return { x: ptr.sx + dx * sx, y: ptr.sy + dy * sy };
  };
  view.addEventListener('pointerdown', e => {
    // Ctrl+左键 / 右键：移动窗口，不触发互动
    if ((e.ctrlKey && e.button === 0) || e.button === 2) {
      e.preventDefault();
      startWindowMove(view, e);
      return;
    }
    if (!controller || e.button !== 0) return;
    e.preventDefault();
    view.setPointerCapture(e.pointerId);
    let p = localPoint(e);
    let hits = makeAdapter().hits(p.x, p.y);
    // 「从这里拖动」提示的圆点/文字不是真实热区：按在提示标记范围内时以提示点起手，
    // 否则用户按在标记上拖动会因为落点偏离热区（如阿尔萨斯 TouchIdle1 只在点附近）而毫无反应。
    const hp = hintCandidates.find(c => c.id === hintAreaId);
    if (hp && hp.gesture === 'drag') {
      const mr = hintMarker.getBoundingClientRect();
      if (e.clientX >= mr.left && e.clientX <= mr.right && e.clientY >= mr.top && e.clientY <= mr.bottom) {
        const ph = makeAdapter().hits(hp.x, hp.y);
        if (ph.length) {
          const raw = { x: p.x, y: p.y };
          p = { x: hp.x, y: hp.y };
          hits = ph;
          pointer = { id: e.pointerId, ox: raw.x, oy: raw.y, sx: p.x, sy: p.y, moved: false, hits, playSeqAt: playSeq, amp: dragAmplify(hits) };
          controller.start(hits, p.x, p.y, { x: look.x, y: look.y });
          return;
        }
      }
    }
    pointer = { id: e.pointerId, ox: p.x, oy: p.y, sx: p.x, sy: p.y, moved: false, hits, playSeqAt: playSeq, amp: dragAmplify(hits) };
    controller.start(hits, p.x, p.y, { x: look.x, y: look.y });
  });
  view.addEventListener('pointermove', e => {
    const p = localPoint(e);
    // 视线跟随
    look.x = Math.max(-1, Math.min(1, (p.x / Math.max(1, view.clientWidth) - 0.5) * 2));
    look.y = Math.max(-1, Math.min(1, (p.y / Math.max(1, view.clientHeight) - 0.5) * 2));
    if (pointer && e.pointerId === pointer.id) {
      const mp = dragPoint(pointer, p);
      if (Math.hypot(mp.x - pointer.sx, mp.y - pointer.sy) > 12) pointer.moved = true;
      controller.move(mp.x, mp.y, { x: look.x, y: look.y });
    }
  });
  const release = e => {
    if (!pointer || e.pointerId !== pointer.id) return;
    const p = localPoint(e);
    const p0 = pointer;
    const mp = dragPoint(p0, p);
    const consumed = controller.end(mp.x, mp.y, false, p0.hits);
    pointer = null;
    // 点击（非拖动）但没有触发任何动作（未调用 adapter.play）→ 随机播放一条语音
    // 注：不能只看 consumed —— 参数区/长按区的释放分支也会 consumed=true 但并无动作播放。
    const st = controller.state || {};
    const played = playSeq !== p0.playSeqAt;
    const random = e.type === 'pointerup' && !p0.moved && !played && !st.busy && !st.motionPending;
    if (e.type === 'pointerup') report({ level: 'tap', consumed: !!consumed, played, random });
    if (random) playRandomVoice();
    lastHintSig = '';
    setTimeout(updateHint, 600); // 互动结束后刷新提示
  };
  view.addEventListener('pointerup', release);
  view.addEventListener('pointercancel', release);
  view.addEventListener('contextmenu', e => e.preventDefault());
  // Ctrl+滚轮缩放窗口（模型自动重适配）
  view.addEventListener('wheel', e => {
    if (!e.ctrlKey || !window.petAPI) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
    const size = Math.round(Math.min(1000, Math.max(200, app.screen.width * factor)));
    window.petAPI.setSize(size);
  }, { passive: false });
}

function bindDragbar() {
  const bar = document.getElementById('dragbar');
  let dragging = false, lastX = 0, lastY = 0;
  bar.addEventListener('pointerdown', e => {
    dragging = true; lastX = e.screenX; lastY = e.screenY;
    bar.setPointerCapture(e.pointerId);
  });
  bar.addEventListener('pointermove', e => {
    if (!dragging || !window.petAPI) return;
    window.petAPI.drag(e.screenX - lastX, e.screenY - lastY);
    lastX = e.screenX; lastY = e.screenY;
  });
  bar.addEventListener('pointerup', () => { dragging = false; });
}

// 窗口尺寸变化后：画布跟随窗口大小，模型按画布重新适配
// 场景型角色（如 buleisite_3「良夜春景」）的 moc 声明画布（naturalW）远小于 drawable 实际顶点范围
// （实测 12000 声明 vs 75598 实际），只按 naturalW 缩放会让美术内容宽达画布两倍、右侧角色被裁。
// 因此先按 naturalW 给出基准缩放，再按「实际可见美术包围盒」二次校正：内容溢出画布时按包围盒重算
// 缩放并把画面中心对齐画布中心；普通立绘模型 artBounds 本就贴合画布，不会触发二次校正。
const FIT_MARGIN = 12; // 画布四周留白（CSS px），避免边缘贴边裁切
// 场景校正基准（模型坐标）：首次 fit（加载完成后的初始待机姿态）采样一次 artBounds 并缓存，
// 后续窗口缩放/切分辨率复用同一基准。否则某次 resize 恰好落在动作特效帧上（如拖拽动作把
// 黑幕拉出 7 倍包围盒）会把整个模型永久误缩成针尖。
let fitBoxModel = null; // { w, h, dx, dy }：模型单位尺寸；dx/dy 为美术中心相对 live 锚点的模型坐标偏移
let fitResampleTimer = null; // 入场特效消散后重采样干净基准的定时器
function computeFitBox(baseScale) {
  const art = artBounds();
  if (!art || !Number.isFinite(art.minX)) return null;
  const cx = (art.minX + art.maxX) / 2, cy = (art.minY + art.maxY) / 2;
  return {
    w: (art.maxX - art.minX) / baseScale,
    h: (art.maxY - art.minY) / baseScale,
    dx: (cx - app.screen.width / 2) / baseScale,
    dy: (cy - app.screen.height / 2) / baseScale,
  };
}
function fit() {
  if (!live || !app || !naturalW) return;
  // 画布只占模型区（窗口顶部），底部独立区域放台词与提示栏，避免遮挡模型
  const cw = Math.max(1, stage.clientWidth), ch = Math.max(1, stage.clientHeight);
  const res = targetResolution();
  // 分辨率或逻辑尺寸变化都要 resize：第三参数 resolution 让 buffer 按倍率放大，
  // autoDensity 保证 canvas CSS 尺寸仍是逻辑尺寸（不会跟着变大）
  const bufW = Math.round(cw * res), bufH = Math.round(ch * res);
  if (app.renderer.width !== bufW || app.renderer.height !== bufH || app.renderer.resolution !== res) {
    app.renderer.resize(cw, ch, res);
  }
  const baseScale = (app.screen.width / naturalW) * 1.02;
  live.scale.set(baseScale);
  live.x = app.screen.width / 2;
  live.y = app.screen.height / 2;
  live.updateTransform();

  // 按实际美术包围盒二次校正：仅当内容严重溢出画布时介入（场景型模型）。
  // 普通立绘因基准 1.02 系数 artBounds 约为画布 1.2 倍，属正常留白范围，不应被缩小。
  // 场景型模型（如 buleisite_3）实测约为画布 2 倍，需按包围盒重算缩放并居中。
  try {
    if (!fitBoxModel) fitBoxModel = computeFitBox(baseScale);
    const box = fitBoxModel;
    if (box && box.w > 0 && box.h > 0) {
      const overflowRatio = Math.max((box.w * baseScale) / cw, (box.h * baseScale) / ch);
      if (overflowRatio > 1.5) {
        const limitW = cw - FIT_MARGIN * 2, limitH = ch - FIT_MARGIN * 2;
        const fitScale = Math.min(limitW / box.w, limitH / box.h);
        if (Number.isFinite(fitScale) && fitScale > 0) {
          live.scale.set(fitScale);
          // 居中：美术中心相对锚点的偏移按新缩放换算
          live.x = cw / 2 - box.dx * fitScale;
          live.y = ch / 2 - box.dy * fitScale;
          live.updateTransform();
          report({ level: 'fit-scene', model: MODEL_ID, ratio: overflowRatio.toFixed(2), scale: fitScale.toFixed(4) });
        }
      }
    }
  } catch (e) {
    report({ level: 'fit-art-error', msg: String(e?.message || e) });
  }
  layoutDock(true);
  scheduleDockAnchor();
}
window.addEventListener('resize', fit);

// controller 的计时挂到 Pixi ticker 上（不再单独开 60fps rAF 循环）。
// 自适应帧率：有互动/刚操作过 30fps；纯待机降到 20fps（呼吸/摇摆依然顺滑，开销再降三分之一）。
const FPS_ACTIVE = 30, FPS_IDLE = 20, ACTIVE_WINDOW = 3500;
let lastActive = 0;
function bumpActive() { lastActive = performance.now(); }
function startControllerTick() {
  app.ticker.add(() => {
    if (destroyed || !controller) return;
    const active = performance.now() - lastActive < ACTIVE_WINDOW || controller.state?.busy || controller.state?.motionPending;
    const target = active ? FPS_ACTIVE : FPS_IDLE;
    if (app.ticker.maxFPS !== target) app.ticker.maxFPS = target;
    controller.tick(Math.min(0.1, (app.ticker.deltaMS || 33) / 1000));
  });
  for (const t of ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown']) {
    window.addEventListener(t, bumpActive, { passive: true });
  }
}

// 加载 / 热切换模型：只替换模型与控制器，Pixi 应用、事件绑定、ticker 全程只建立一次
let loadToken = 0;
async function loadModel(id) {
  const token = ++loadToken;
  loading.style.display = '';
  loading.textContent = '正在加载 ' + id + '…';
  report({ level: 'switch-start', model: id });
  // 若 WebGL 上下文已丢失，当前渲染器画不出任何东西，热切换只会“看着没反应”。
  // 直接重载页面（URL 带目标 model）重建上下文，一步到位恢复。
  try {
    const gl = app?.renderer?.gl;
    if (gl && gl.isContextLost && gl.isContextLost()) {
      report({ level: 'ctxlost-reload', model: id });
      let n = 0;
      try { n = Number(sessionStorage.getItem('ctxReload') || 0); } catch {}
      if (n < 2) {
        try { sessionStorage.setItem('ctxReload', String(n + 1)); } catch {}
        location.replace(location.pathname + '?model=' + encodeURIComponent(id));
      }
      return;
    }
  } catch {}
  try {
    const [cat, audioCfg] = await Promise.all([
      getJson(`${BASE}/catalog/${id}.json`),
      // 语音权威数据在 model-audio/<id>.json：部分角色 catalog.voice 是空的
      // （如星灯堡/吾妻/新农等 18 个已下载角色），只读 catalog 会导致全部互动静音。
      getJson(`${BASE}/model-audio/${id}.json`).catch(() => null),
    ]);
    if (token !== loadToken) return; // 期间又有新切换请求，放弃本次
    if (audioCfg?.voice?.activeClips?.length) {
      cat.voice = audioCfg.voice;
      cat.voiceBank = audioCfg.voiceBank || cat.voiceBank;
    }
    // 模型入口以 catalog.modelUrl 为准（新角色在 assets/live2d/<id>/），回退旧约定 models/<id>/
    const model3Local = (typeof cat.modelUrl === 'string' && cat.modelUrl.startsWith('/azurlane-interaction/'))
      ? '/assets' + cat.modelUrl
      : `${BASE}/models/${id}/${id}.model3.json`;
    const model3 = await getJson(model3Local);
    if (token !== loadToken) return;
    catalog = cat;
    fillCaptions(catalog, id);
    report({ level: 'step', msg: 'config loaded', model: id, voiceClips: cat.voice?.activeClips?.length || 0 });
    rewriteModelPaths(model3, model3Local);
    modelTextures = (model3.FileReferences?.Textures || []).slice();
    loginBlackCache = null; // 换模型后重新检测黑底图层
    fitBoxModel = null; // 换模型后按新模型初始姿态重新采样场景适配基准
    clearActionCleanup();
    loginActive = false;
    loginHideDrawables = new Set();
    backdropHideDrawables = new Set(); // 换模型后重新识别纯色背景填充板
    artExcludeIdx = new Set(); // 换模型后重算包围盒排除集
    clearTimeout(loginClearTimer);

    // 卸载旧模型（保留 Pixi 应用本体，避免重复绑定事件/渲染循环）
    stopVoice();
    if (live) {
      try { app.stage.removeChild(live); } catch {}
      try { live.destroy({ children: true, texture: false, baseTexture: false }); } catch {}
      live = null;
    }
    buffers.clear(); // 换角色后语音不同，丢弃旧解码缓存
    pendingDecodes.clear();

    // Cubism4ModelSettings 要求 settings.url 为字符串，用于解析 FileReferences 相对路径。
    model3.url = `${location.origin}${model3Local}`;
    const settings = new PIXI.live2d.Cubism4ModelSettings(model3);
    settings.resolveURL = f => f; // 路径已是完整本地路径
    const next = await PIXI.live2d.Live2DModel.from(settings, {
      autoInteract: false, autoUpdate: true, motionPreload: PIXI.live2d.MotionPreloadStrategy.NONE,
    });
    if (token !== loadToken) { try { next.destroy(); } catch {} return; }
    live = next;
    MODEL_ID = id;
    app.stage.addChild(live);
    live.anchor.set(0.5, 0.5);
    naturalW = live.internalModel.width;

    internal = live.internalModel;
    const core = internal.coreModel.getModel();
    indexes = new Map(core.parameters.ids.map((id, i) => [id, i]));
    configurePortraitMotions(internal.motionManager, cat, core.parameters);
    installLoginOverlayHook();

    hotspots = (cat.interaction?.hitAreas || [])
      .map(area => ({ ...area, index: internal.getDrawableIndex(area.id) }))
      .filter(h => h.index >= 0);
    backdropHideDrawables = detectBackdropDrawables();
    // 合并超大纯色蒙层（如安妮女王复仇号「隐秘之拥的呼唤」的巨型黑底），
    // 避免其撑大 artBounds 触发误缩放；渲染隐藏与包围盒排除共用同一集合。
    for (const i of detectOversizedMatte()) backdropHideDrawables.add(i);
    // 隐藏散落在画布四周的大块部件（模型专属特调，如安妮女王复仇号的紫色触手/船帆）
    for (const i of detectDetachedParts()) backdropHideDrawables.add(i);
    if (backdropHideDrawables.size) report({ level: 'step', msg: 'backdrop hidden', model: id, n: backdropHideDrawables.size });
    updateArtExclude(); // 模型专属：从包围盒采样排除远离主体的装饰图层（渲染保留）
    // 必须在 internal/hotspots 就绪后调用 fit：artBounds 依赖它们，之前放在赋值前导致场景模型首次加载不校正。
    fit();
    report({ level: 'step', msg: 'model ready', model: id, hotspots: hotspots.length, total: cat.interaction?.hitAreas?.length || 0 });

    // 对齐参考：favor 取模型内最高好感度门槛，避免 _ex 变体/高门槛动作被误判不可用而漏掉互动。
    controller = new Live2DController(cat, makeAdapter(), { storage: null, favor: highestFavor(cat) });
    // 重置提示导航状态，避免沿用上一角色的候选区
    hintCandidates = []; hintAreaId = null; hintManual = false;
    hintAdvance = false; hintInteractionCount = 0; zeroCandidateTicks = 0; lastInteractAt = Date.now();
    hintVisits = new Map(); lastHintSig = ''; lastCandidatesKey = '';
    hintMarker.hidden = true; hintNav.hidden = true;

    loading.style.display = 'none';
    showHint((cat.characterName || cat.name || id) + ' · 点击与我互动吧');
    controller.playIdle();
    updateHint();
    dockAnchorY = -1; dockAnchorW = 0; // 换角色后旧锚点失效
    layoutDock(true);
    scheduleDockAnchor(0);
    // 入场/待机首帧里，部分模型的巨型特效图层（如水花、聚焦线、蓝天副层）opacity 尚>0，
    // 会把 fitBoxModel 首次采样撑大数倍（实测 xinzexi_3 达 naturalW 的 6.5 倍），
    // 使模型被永久缩到针尖、放大窗口也无用。等特效消散后用干净帧重采样一次基准。
    // 真实场景型模型（如 buleisite_3）稳定帧仍保留大内容，重采样不影响其正确判定。
    clearTimeout(fitResampleTimer);
    const resampleToken = loadToken;
    fitResampleTimer = setTimeout(() => {
      if (destroyed || token !== resampleToken || !live) return;
      fitBoxModel = null;
      fit();
      report({ level: 'fit-resampled', model: id, scale: live.scale.x.toFixed(5) });
    }, 1400);
    try { sessionStorage.removeItem('ctxReload'); } catch {} // 成功渲染一轮，重置上下文丢失计数
    report({ level: 'switch-done', model: id });
  } catch (e) {
    loading.style.display = '';
    loading.textContent = '加载失败：' + e.message;
    report({ level: 'fatal', model: id, msg: e.message, stack: String(e.stack || '').slice(0, 500) });
    console.error(e);
  }
}

async function main() {
  try {
    // 性能：30 帧足够 Live2D 待机丝滑，渲染/GPU/CPU 开销减半；low-power 优先集显省电；
    // 关抗锯齿（透明桌宠以轮廓边缘为主，收益小、开销大）。
    app = new PIXI.Application({
      width: 520, height: 520,
      backgroundAlpha: 0,
      transparent: true,
      autoStart: true,
      antialias: false,
      powerPreference: 'low-power',
      // autoDensity：让 canvas CSS 尺寸保持逻辑像素、buffer 按 resolution 放大，高分屏才真正清晰
      autoDensity: true,
      resolution: targetResolution(),
    });
    app.ticker.maxFPS = 30;
    stage.appendChild(app.view);
    app.ticker.start();

    // WebGL 上下文偶发丢失（GPU 进程重启/显存回收）会让画面永久空白且后续切换都看不到变化。
    // 监听丢失事件并自动重载页面，用当前 model 参数重建渲染器，实现自愈。
    // 用 sessionStorage 计数防止 GPU 持续崩溃时无限重载（同一会话最多 2 次）。
    app.view.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      report({ level: 'ctxlost', model: MODEL_ID });
      let n = 0;
      try { n = Number(sessionStorage.getItem('ctxReload') || 0); } catch {}
      if (n >= 2) { report({ level: 'ctxlost-giveup' }); return; }
      try { sessionStorage.setItem('ctxReload', String(n + 1)); } catch {}
      try { location.replace(location.pathname + '?model=' + encodeURIComponent(MODEL_ID)); } catch {}
    }, false);

    await loadModel(MODEL_ID);

    bindInteraction();
    bindDragbar();
    bindHintUI();
    bindDockDrag();
    bindClickThrough();
    startControllerTick();
  } catch (e) {
    loading.textContent = '加载失败：' + e.message;
    report({ level: 'fatal', msg: e.message, stack: String(e.stack || '').slice(0, 500) });
    console.error(e);
  }
}
main();




