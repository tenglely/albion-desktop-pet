// 阿尔比恩桌宠渲染层：加载本地 Live2D 模型，复用原查看器 controller 实现点击互动。
// 互动提示（点这里/长按这里/从这里拖动 + 下一处导航）移植自 arthub-viewer-web 查看器。
import { Live2DController, voiceClip, motionCue, basicActions } from './vendor/live2dengine/controller.mjs';
import { configurePortraitMotions } from './vendor/live2dengine/portrait-motion.mjs';

const MODEL_ID = 'aerbien_3';
const BASE = '/assets/azurlane-interaction';
const PIXI = window.PIXI;
const stage = document.getElementById('stage');
const loading = document.getElementById('loading');
const hint = document.getElementById('hint');
const hintMarker = document.getElementById('hint-marker');
const hintText = document.getElementById('hint-marker-text');
const hintNav = document.getElementById('hint-nav');
const hintCount = document.getElementById('hint-count');
const nextBtn = document.getElementById('next-hint');
const execBtn = document.getElementById('exec-hint');
const execMode = document.getElementById('exec-mode');
const tipsBtn = null; // 提示开关已移至托盘菜单，不再显示屏幕按钮

let app, live, internal, controller, catalog, indexes, look = { x: 0, y: 0 };
let hotspots = [], audioCtx, buffers = new Map(), currentVoice = null;
let destroyed = false;
let naturalW = 0;

// ---- 互动提示状态 ----
const HINT_LABELS = { tap: '点这里', hold: '长按这里', drag: '从这里拖动' };
const HINT_SAMPLES = [.5, .25, .75, .125, .875, .375, .625, .04, .96];
let hintsEnabled = false; // 互动提示默认关闭（由托盘菜单开启）
let hintCandidates = [];
let hintAreaId = null;
let hintManual = false;
let hintVisits = new Map();
let lastHintSig = '';
let lastCandidatesKey = '';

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

function rewriteModelPaths(settings) {
  // 把 /azurlane-interaction/... 重写为 /assets/azurlane-interaction/...
  const f = settings.FileReferences;
  const fix = p => (typeof p === 'string' && p.startsWith('/azurlane-interaction/')) ? '/assets' + p : p;
  if (f) {
    f.Moc = fix(f.Moc);
    f.Physics = fix(f.Physics);
    f.Pose = fix(f.Pose);
    if (Array.isArray(f.Textures)) f.Textures = f.Textures.map(fix);
    for (const group of Object.values(f.Motions || {})) for (const c of group) c.File = fix(c.File);
  }
  return settings;
}

async function decodeAudio(url) {
  if (buffers.has(url)) return buffers.get(url);
  const res = await fetch(url);
  if (!res.ok) throw new Error('音频读取失败 ' + res.status);
  const buf = await audioCtx.decodeAudioData(await res.arrayBuffer());
  buffers.set(url, buf);
  return buf;
}

function stopVoice() {
  if (currentVoice) { try { currentVoice.stop(); } catch {} currentVoice = null; }
}

async function playClip(clip) {
  if (!clip?.url) return;
  const localUrl = '/assets' + clip.url;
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
  await playClip(voiceClip(catalog, cue, controller?.state?.favor || 0));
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

let hintTimer;
function report(obj) {
  try { fetch('/__report', { method: 'POST', body: JSON.stringify(obj) }); } catch {}
}
window.addEventListener('error', e => report({ level: 'error', msg: e.message, src: e.filename, line: e.lineno }));
window.addEventListener('unhandledrejection', e => report({ level: 'rejection', msg: String(e.reason?.message || e.reason) }));

// 台词字幕显隐（托盘「台词」控制，默认显示）
let subtitleVisible = true;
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
    finish: () => {},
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
// 判断区域是否有可解析的动画/语音反馈（纯参数拖动区没有画面反馈，不进提示）
function areaHasAction(areaId) {
  if (Object.hasOwn(basicActions, areaId)) return true;
  const cfg = catalog.interaction.configs.find(c => c.draw_able_name === areaId);
  if (!cfg) return false;
  const t = cfg.action_trigger || {};
  const acts = [
    ...(Array.isArray(t.action) ? t.action : [t.action]),
    ...(t.action_list || []).map(s => s.action),
  ].filter(Boolean);
  return acts.some(a => controller.resolve(a));
}

function findHintPoint(area, gestures) {
  const vs = area.vertices;
  if (!vs.length) return null;
  const w = app.screen.width, h = app.screen.height;
  const xs = vs.map(p => p[0]), ys = vs.map(p => p[1]);
  const left = Math.max(7, Math.min(...xs)), right = Math.min(w - 7, Math.max(...xs));
  // 顶部 34px 是窗口拖动条，提示点避开它
  const top = Math.max(40, Math.min(...ys)), bottom = Math.min(h - 7, Math.max(...ys));
  if (right < left || bottom < top) return null;
  const gesture = gestures.get(area.id);
  const candidate = (x, y) => {
    const hits = makeAdapter().hits(x, y);
    if (!hits.length) return null;
    // 同手势的最上层命中必须是该区域，否则视为被遮挡
    if (hits.find(id => gestures.get(id) === gesture) !== area.id) return null;
    return { id: area.id, x, y, gesture };
  };
  for (const u of HINT_SAMPLES) for (const v of HINT_SAMPLES) {
    const point = candidate(left + (right - left) * u, top + (bottom - top) * v);
    if (point) return point;
  }
  const stride = Math.max(1, Math.ceil(vs.length / 24));
  for (let i = 0; i < vs.length; i += stride) {
    const a = vs[i], b = vs[(i + 1) % vs.length];
    const point = candidate((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
    if (point) return point;
  }
  return null;
}

function hintSig() {
  const s = controller?.state || {};
  return [s.busy, s.motionPending, s.interactions, s.idleIndex, app?.screen.width, app?.screen.height].join('|');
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
  const sigChanged = sig !== lastHintSig;
  if (!sigChanged && !hintManual && hintMarker.hidden === false) return; // 状态没变则不重算
  lastHintSig = sig;
  hintManual = false;

  const source = catalog.interaction.hitAreas;
  const regions = new Map(makeAdapter().polygons().map(a => [a.id, a]));
  const gestures = new Map();
  for (const area of source) {
    const g = controller.hintGesture(area.id);
    if (g && areaHasAction(area.id)) gestures.set(area.id, g);
  }
  const candidates = [];
  for (let i = 0; i < source.length; i++) {
    const area = regions.get(source[i].id);
    if (!area || !gestures.get(area.id)) continue;
    const point = findHintPoint(area, gestures);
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
    return;
  }
  nextBtn.disabled = false;
  execBtn.disabled = false;
  let pick;
  if (hintAreaId && candidates.some(p => p.id === hintAreaId) && lastHintSig === sig) {
    pick = candidates.findIndex(p => p.id === hintAreaId);
  } else {
    // 自动轮换：优先选访问次数最少的区域，让每个互动分支都有机会
    const visits = candidates.map(p => hintVisits.get(p.id) || 0);
    const least = Math.min(...visits);
    pick = candidates.findIndex(p => (hintVisits.get(p.id) || 0) === least);
  }
  const point = candidates[pick];
  hintAreaId = point.id;
  hintVisits.set(point.id, (hintVisits.get(point.id) || 0) + 1);
  hintMarker.hidden = false;
  hintNav.hidden = false; // 正常提示路径也要确保导航栏可见
  hintText.textContent = HINT_LABELS[point.gesture] || '点这里';
  hintMarker.style.left = point.x + 'px';
  hintMarker.style.top = point.y + 'px';
  hintCount.textContent = `可互动 ${pick + 1} / ${candidates.length}`;
}

// 模拟执行当前提示点的互动：点一下 / 长按 / 拖动（复现真实指针时序）
let executing = false;
function executeHint() {
  if (executing || !controller || !live) return;
  const mode = execMode.value;
  const point = hintCandidates.find(p => p.id === hintAreaId) || hintCandidates[0];
  if (!point) { showHint('当前没有可执行的互动点'); return; }
  const gesture = mode === 'auto' ? (point.gesture || 'tap') : mode;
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
    // 拖动：分步 move 划出轨迹（向右下 70×26px），结束不判为点击
    controller.start(hits, point.x, point.y, world);
    const steps = 6, dx = 70, dy = 26;
    let i = 0;
    const step = () => {
      i++;
      const t = i / steps;
      controller.move(point.x + dx * t, point.y + dy * t, world);
      if (i < steps) setTimeout(step, 55);
      else setTimeout(() => {
        controller.end(point.x + dx, point.y + dy, false, hits, 1);
        executing = false;
      }, 90);
    };
    setTimeout(step, 55);
    // 拖动结束 1.2s 后若没有任何动作播放，说明是纯参数区，明确告知
    setTimeout(() => {
      if (!executing && !controller.state.busy && hint.textContent.includes('已执行')) {
        showHint('已模拟拖动 · 该区域为参数区，无动画反馈');
      }
    }, 1200 + steps * 55 + 90);
  } else {
    // 点一下：按下后立即抬起（elapsed<0.5 且位移<12 判定为 click）
    controller.start(hits, point.x, point.y, world);
    controller.end(point.x, point.y, false, hits, 0.08);
    executing = false;
  }
  showHint('已执行：' + (HINT_LABELS[gesture] || gesture));
  lastHintSig = '';
  setTimeout(updateHint, 1600); // 互动后刷新提示点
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
    hintMarker.hidden = false;
    hintText.textContent = HINT_LABELS[point.gesture] || '点这里';
    hintMarker.style.left = point.x + 'px';
    hintMarker.style.top = point.y + 'px';
    hintCount.textContent = `可互动 ${next + 1} / ${hintCandidates.length}`;
    // 避免自动轮换立即覆盖手动选择
    hintManual = true;
    nextBtn.disabled = false;
  });
  execBtn.addEventListener('click', executeHint);
  window.petAPI?.onCommand?.(cmd => {
    if (cmd?.type === 'hints') {
      hintsEnabled = !!cmd.on;
      lastHintSig = '';
      updateHint();
    }
    if (cmd?.type === 'subtitle') {
      subtitleVisible = !!cmd.on;
      if (!subtitleVisible) hint.classList.remove('show'); // 立即隐藏正在显示的台词
    }
  });
  setInterval(updateHint, 1200);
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
    const p = localPoint(e);
    const hits = makeAdapter().hits(p.x, p.y);
    pointer = { id: e.pointerId, x: p.x, y: p.y, sx: p.x, sy: p.y, moved: false, hits, playSeqAt: playSeq };
    controller.start(hits, p.x, p.y, { x: look.x, y: look.y });
  });
  view.addEventListener('pointermove', e => {
    const p = localPoint(e);
    // 视线跟随
    look.x = Math.max(-1, Math.min(1, (p.x / Math.max(1, view.clientWidth) - 0.5) * 2));
    look.y = Math.max(-1, Math.min(1, (p.y / Math.max(1, view.clientHeight) - 0.5) * 2));
    if (pointer && e.pointerId === pointer.id) {
      if (Math.hypot(p.x - pointer.sx, p.y - pointer.sy) > 12) pointer.moved = true;
      controller.move(p.x, p.y, { x: look.x, y: look.y });
    }
  });
  const release = e => {
    if (!pointer || e.pointerId !== pointer.id) return;
    const p = localPoint(e);
    const p0 = pointer;
    const consumed = controller.end(p.x, p.y, false, p0.hits);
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
function fit() {
  if (!live || !app || !naturalW) return;
  if (app.renderer.width !== window.innerWidth || app.renderer.height !== window.innerHeight) {
    app.renderer.resize(window.innerWidth, window.innerHeight);
  }
  const scale = (app.screen.width / naturalW) * 1.02;
  live.scale.set(scale);
  live.x = app.screen.width / 2;
  live.y = app.screen.height / 2;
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

async function main() {
  try {
    const [cat, model3] = await Promise.all([
      getJson(`${BASE}/catalog/${MODEL_ID}.json`),
      getJson(`${BASE}/models/${MODEL_ID}/${MODEL_ID}.model3.json`),
    ]);
    catalog = cat;
    report({ level: 'step', msg: 'config loaded' });
    rewriteModelPaths(model3);

    // 性能：30 帧足够 Live2D 待机丝滑，渲染/GPU/CPU 开销减半；low-power 优先集显省电；
    // 关抗锯齿（透明桌宠以轮廓边缘为主，收益小、开销大）。
    app = new PIXI.Application({
      width: 520, height: 520,
      backgroundAlpha: 0,
      transparent: true,
      autoStart: true,
      antialias: false,
      powerPreference: 'low-power',
      resolution: 1,
    });
    app.ticker.maxFPS = 30;
    stage.appendChild(app.view);
    app.ticker.start();

    loading.textContent = '正在加载立绘…';
    // Cubism4ModelSettings 要求 settings.url 为字符串，用于解析 FileReferences 相对路径。
    model3.url = `${location.origin}${BASE}/models/${MODEL_ID}/${MODEL_ID}.model3.json`;
    const settings = new PIXI.live2d.Cubism4ModelSettings(model3);
    settings.resolveURL = f => f; // 路径已是完整本地路径
    live = await PIXI.live2d.Live2DModel.from(settings, {
      autoInteract: false, autoUpdate: true, motionPreload: PIXI.live2d.MotionPreloadStrategy.NONE,
    });
    app.stage.addChild(live);
    live.anchor.set(0.5, 0.5);
    naturalW = live.internalModel.width;
    fit();

    internal = live.internalModel;
    const core = internal.coreModel.getModel();
    indexes = new Map(core.parameters.ids.map((id, i) => [id, i]));
    configurePortraitMotions(internal.motionManager, cat, core.parameters);

    hotspots = (catalog.interaction?.hitAreas || [])
      .map(area => ({ ...area, index: internal.getDrawableIndex(area.id) }))
      .filter(h => h.index >= 0);
    report({ level: 'step', msg: 'model ready', hotspots: hotspots.length, total: catalog.interaction.hitAreas.length });

    controller = new Live2DController(catalog, makeAdapter(), { storage: null, favor: 0 });
    bindInteraction();
    bindDragbar();
    bindHintUI();
    startControllerTick();

    loading.style.display = 'none';
    showHint('阿尔比恩来朱阁 · 点击与我互动吧');
    controller.playIdle();
    updateHint();
  } catch (e) {
    loading.textContent = '加载失败：' + e.message;
    report({ level: 'fatal', msg: e.message, stack: String(e.stack || '').slice(0, 500) });
    console.error(e);
  }
}
main();
