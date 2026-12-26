// 通用碧蓝航线 Live2D 角色资源下载器（主进程用）。
// 参考 _download_assets.mjs，改为接受任意 model id 并回报进度。
const fs = require('fs');
const path = require('path');

const ROOT = 'https://pub-2fce895fa94641b3af8247bf22456ca2.r2.dev';
const A = '/azurlane-interaction';

// ArtHub 查看器把新角色资源放在 R2 的 updates/... 新目录（旧路径会 404），
// 站点通过 arthub-cos-config.js 的 assetOverrides 做路径重定向；下载器复用同一份映射。
// 同时兼容配置里的绝对资源地址：新角色语音是 https 绝对 URL（指向 updates/...）。
const OVERRIDE_CONFIG_URLS = [
  'https://arthub.skin/arthub-cos-config.js', // 映射最全（含最新角色的 voices1 版本）
  'https://talors1225.github.io/arthub-viewer-web/arthub-cos-config.js',
];
// 站点配置尾部会追加本地预览脚本（if (...) { ... }），用 lastIndexOf('}') 会把后面的 JS 一起吞进 JSON 导致解析失败。
// 从赋值处的大括号开始做括号平衡扫描，只截取 ARTHUB_COS_CONFIG 对象本身。
function parseCosConfig(text) {
  const marker = 'window.ARTHUB_COS_CONFIG';
  const i = text.indexOf(marker);
  const start = text.indexOf('{', i >= 0 ? i : 0);
  if (start < 0) return null;
  let depth = 0, inStr = false, quote = '', esc = false;
  for (let j = start; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(start, j + 1));
    }
  }
  return null;
}
let overridePromise = null;
function loadAssetOverrides() {
  if (overridePromise) return overridePromise;
  overridePromise = (async () => {
    // 两个源并行拉取并合并：任一源抖动不会丢掉另一源的映射，主源 arthub.skin 优先。
    for (let round = 1; round <= 3; round++) {
      const results = await Promise.all(OVERRIDE_CONFIG_URLS.map(async url => {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
          if (!res.ok) return [];
          return Object.entries(parseCosConfig(await res.text())?.assetOverrides || {});
        } catch { return []; }
      }));
      const merged = new Map();
      for (const entries of results) {
        for (const [k, v] of entries) if (!merged.has(k)) merged.set(k, v);
      }
      if (merged.size) return [...merged.entries()];
      if (round < 3) await new Promise(r => setTimeout(r, 1000 * round));
    }
    // 全部失败时不缓存空结果，下一次下载重新尝试；否则该进程内所有依赖重定向的新角色都会按旧路径 404。
    overridePromise = null;
    return [];
  })();
  return overridePromise;
}

// 资源引用 → /azurlane-interaction/... 路径：
// 绝对地址取 pathname；相对路径（model3 的贴图/动作引用）按所在目录补全；范围外返回 null。
function toAssetPath(ref, baseDir) {
  if (typeof ref !== 'string' || !ref) return null;
  let p;
  if (/^https?:\/\//i.test(ref)) {
    try { p = new URL(ref).pathname; } catch { return null; }
  } else if (ref.startsWith('/')) {
    p = ref;
  } else {
    try { p = new URL(ref, 'https://x.invalid' + (baseDir || '/')).pathname; } catch { return null; }
  }
  return p.startsWith(A + '/') ? p : null;
}

// 与站点 arthub-cos.js resolve() 相同：路径精确匹配，或以 / 结尾时按前缀匹配替换目标。
function remoteFor(overrides, urlPath) {
  for (const [from, to] of overrides) {
    if (urlPath === from || (from.endsWith('/') && urlPath.startsWith(from))) {
      return to + urlPath.slice(from.length);
    }
  }
  return ROOT + urlPath;
}

function localPath(rootOut, urlPath) {
  const root = path.resolve(rootOut);
  const rel = String(urlPath).replace(/^\/+/, '');
  const dest = path.resolve(root, rel);
  if (!dest.startsWith(root + path.sep)) throw new Error('非法资源路径: ' + urlPath);
  return dest;
}

function collectUrls(model3, catalog, audio) {
  const files = new Set();
  const f = model3?.FileReferences || {};
  if (f.Moc) files.add(f.Moc);
  if (f.Physics) files.add(f.Physics);
  if (f.Pose) files.add(f.Pose);
  for (const p of f.Textures || []) if (p) files.add(p);
  for (const group of Object.values(f.Motions || {})) for (const c of group || []) if (c?.File) files.add(c.File);
  for (const clip of catalog?.voice?.activeClips || []) if (clip?.url) files.add(clip.url);
  // 语音的真正来源是 model-audio/voice：不少角色 catalog.voice 为空，
  // 只按 catalog 收集会漏掉全部语音文件（下载后互动静音）。
  for (const clip of audio?.voice?.activeClips || []) if (clip?.url) files.add(clip.url);
  for (const bank of ['se-skin', 'se-skininteractive']) {
    for (const clip of audio?.soundBanks?.[bank] || []) if (clip?.url) files.add(clip.url);
  }
  return [...files];
}

/**
 * 下载一个角色的全部资源。
 * 远程 r2.dev 单连接只有 ~40-70KB/s 且每个请求有 1~2.5s 延迟，串行下载一个角色要 3~4 分钟；
 * 这里改为：配置并行获取 + 大文件（贴图/moc3）按 512KB 分片 + 全局 8 并发连接池。
 * @param {string} id 模型 id（如 aerbien_3）
 * @param {(p:{phase:string,done:number,total:number,bytes:number,label:string})=>void} onProgress
 * @returns {Promise<{files:number,bytes:number,skipped:number}>}
 */
// 并发连接数：r2.dev 在部分网络下对同时建连较敏感（并发高时 connect timeout 明显增多，
// 实测单连接稳定、8 并发易超时），降到 4 以换取连接稳定性；配合更强的重试保证总吞吐。
const DOWNLOAD_CONCURRENCY = 4;
const CHUNK_SIZE = 512 * 1024; // 大文件分片大小（字节）

function writeAtomic(dest, buf) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  fs.writeFileSync(tmp, buf);
  try { fs.renameSync(tmp, dest); }
  catch { fs.writeFileSync(dest, buf); try { fs.unlinkSync(tmp); } catch {} }
}

// 网络瞬时失败（代理抖动、TLS 重置、连接超时）很常见：直连 R2 偶发一次 fetch failed，
// 此前配置阶段只请求一次，失败即整体中止（界面只显示“下载失败：fetch failed”）。
// 统一做重试并把底层原因带出来，避免偶发抖动导致整个角色下载不了。
// 实测某些网络环境对 r2.dev 的“连接建立”阶段超时率很高（UND_ERR_CONNECT_TIMEOUT，
// undici 默认 10s connect timeout），但一旦连上传输稳定；因此连接类错误要退避久一点、多试几次。
function isConnectError(e) {
  const code = e?.cause?.code || e?.cause?.message || e?.name || '';
  return /UND_ERR_CONNECT|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|UND_ERR_SOCKET|fetch failed/i.test(String(code));
}
async function fetchRetry(url, { headers, timeout = 120000, tries = 3 } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      return await fetch(url, { headers, signal: AbortSignal.timeout(timeout) });
    } catch (e) {
      lastErr = e;
      if (attempt < tries) {
        // 连接类错误用指数退避 + 抖动，给代理连接/连接池恢复时间；普通错误保持短间隔
        const base = isConnectError(e) ? 900 : 500;
        const wait = Math.min(base * (2 ** (attempt - 1)), 8000) * (0.85 + Math.random() * 0.3);
        await new Promise(r => setTimeout(r, wait));
      }
    }
  }
  const cause = lastErr?.cause?.code || lastErr?.cause?.message || lastErr?.message || 'fetch failed';
  const err = new Error(`网络连接失败（${cause}），请检查网络或代理后重试`);
  err.cause = lastErr;
  throw err;
}

// 探测文件大小与是否带 Content-Encoding（url 为已解析好的远程地址）。
// 注意：r2.dev 会对部分文件（如 .moc3）返回 gzip 编码，此时 Range 分片的是压缩后的字节流，
// 不能直接拼接还原原文件，这类文件必须整文件下载（交给 fetch 自动解压）。
async function probeFile(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(30000) });
    if (!res.ok) return { size: 0, encoded: false };
    return {
      size: Number(res.headers.get('content-length') || 0),
      encoded: !!res.headers.get('content-encoding'),
    };
  } catch { return { size: 0, encoded: false }; }
}

async function downloadCharacter(id, onProgress = () => {}, outRoot) {
  if (!/^[a-z0-9_]+$/i.test(id)) throw new Error('非法角色 id: ' + id);
  // 正式版资源在只读 asar 内，必须写到可写的 userData 目录
  const OUT = outRoot || path.join(__dirname, 'assets');
  fs.mkdirSync(OUT, { recursive: true });

  // 拉取站点路径重定向配置：新角色（如 nabulesi_3）资源在 R2 的 updates/... 目录，旧路径 404
  const overrides = await loadAssetOverrides();
  const remote = (urlPath) => remoteFor(overrides, urlPath);

  let done = 0, bytes = 0, skipped = 0, configDone = 0;
  const tasks = [];
  const report = (label) => onProgress({ phase: 'download', done, total: tasks.length, bytes, label });

  async function fetchJson(urlPath, optional) {
    const dest = localPath(OUT, urlPath);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
      skipped++;
      configDone++;
      return JSON.parse(fs.readFileSync(dest, 'utf8'));
    }
    const res = await fetchRetry(remote(urlPath), { timeout: 120000, tries: 6 });
    if (!res.ok) {
      if (optional && res.status === 404) return null;
      const hint = (res.status === 404 && !overrides.length) ? '（资源重定向配置未加载成功，多为网络抖动，请重试）' : '';
      throw new Error('读取配置失败 ' + urlPath + ' HTTP ' + res.status + hint);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    writeAtomic(dest, buf);
    bytes += buf.length; configDone++;
    onProgress({ phase: 'prepare', done: configDone, total: 4, bytes, label: urlPath });
    return JSON.parse(buf.toString('utf8'));
  }

  onProgress({ phase: 'prepare', done: 0, total: 0, bytes: 0, label: '读取角色配置' });
  // 三个配置互不依赖，并行获取；模型入口依赖 catalog.modelUrl，随后再取
  const [catalog, animators, audio] = await Promise.all([
    fetchJson(`${A}/catalog/${id}.json`, false),
    fetchJson(`${A}/animators/${id}.json`, true),
    fetchJson(`${A}/model-audio/${id}.json`, true),
  ]);
  if (!catalog?.interaction?.hitAreas?.length) throw new Error('该角色无可用互动配置（可能不受桌宠支持）');
  // 模型入口以 catalog.modelUrl 为准（新角色模型放在 assets/live2d/<id>/），回退旧约定 models/<id>/
  const modelPath = (typeof catalog.modelUrl === 'string' && catalog.modelUrl.startsWith(A + '/'))
    ? catalog.modelUrl
    : `${A}/models/${id}/${id}.model3.json`;
  const model3 = await fetchJson(modelPath, false);
  const modelDir = modelPath.replace(/[^/]+$/, '');

  // 引用统一成资源路径：model3 内相对引用按模型目录补全，语音绝对 URL 取 pathname
  const urls = [...new Set(
    collectUrls(model3, catalog, audio).map(p => toAssetPath(p, modelDir)).filter(Boolean)
  )];

  // 本地已完整存在的文件直接跳过
  const pending = [];
  for (const urlPath of urls) {
    const dest = localPath(OUT, urlPath);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) { skipped++; continue; }
    pending.push({ urlPath, dest });
  }

  // 贴图（png）通常占一半以上体积且不会被 CDN 压缩：先并行探测大小，大文件切分片并行拉取
  const chunkable = pending.filter(f => /\.png$/i.test(f.urlPath));
  const probes = await Promise.all(chunkable.map(f => probeFile(remote(f.urlPath))));
  const probeByUrl = new Map(chunkable.map((f, i) => [f.urlPath, probes[i]]));

  const jobs = [];
  for (const f of pending) {
    const probe = probeByUrl.get(f.urlPath);
    const size = probe?.size || 0;
    if (probe && !probe.encoded && size > CHUNK_SIZE) {
      f.chunked = true;
      f.size = size;
      f.buf = Buffer.allocUnsafe(size);
      f.partsLeft = Math.ceil(size / CHUNK_SIZE);
      for (let start = 0; start < size; start += CHUNK_SIZE) {
        jobs.push({ file: f, urlPath: f.urlPath, range: [start, Math.min(size - 1, start + CHUNK_SIZE - 1)] });
      }
    } else {
      jobs.push({ file: f, urlPath: f.urlPath });
    }
  }
  tasks.length = 0;
  tasks.push(...jobs);
  done = 0; // 下载阶段进度按任务重新计数（配置阶段单独用 prepare 上报）
  onProgress({ phase: 'download', done: 0, total: tasks.length, bytes, label: `准备下载 ${pending.length} 个资源（${jobs.length} 个任务）` });

  async function downloadWhole(file) {
    const res = await fetchRetry(remote(file.urlPath), { timeout: 180000, tries: 6 });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    writeAtomic(file.dest, buf);
    bytes += buf.length;
  }

  async function runJob(job) {
    const f = job.file;
    if (f.chunked && f.fallbackDone) return; // 已退化为整文件下载
    const headers = {};
    if (job.range) headers.Range = `bytes=${job.range[0]}-${job.range[1]}`;
    const res = await fetchRetry(remote(job.urlPath), { headers, timeout: 120000, tries: 1 });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (job.range) {
      const need = job.range[1] - job.range[0] + 1;
      if (res.status !== 206 || buf.length !== need || res.headers.get('content-encoding')) {
        // 分片不可靠（服务端压缩 / 不支持 Range）：交给上层改为整文件下载
        const err = new Error('分片不可用');
        err.chunkFallback = true;
        throw err;
      }
      if (f.fallbackDone) return;
      buf.copy(f.buf, job.range[0]);
      f.partsLeft--;
      if (f.partsLeft === 0 && !f.fallbackDone) writeAtomic(f.dest, f.buf);
    } else {
      writeAtomic(f.dest, buf);
    }
    bytes += buf.length;
  }

  async function runJobWithRetry(job) {
    let lastErr;
    const MAX = 6;
    for (let attempt = 0; attempt < MAX; attempt++) {
      try { await runJob(job); return; } catch (e) {
        if (e.chunkFallback) throw e;
        lastErr = e;
        if (attempt === MAX - 1) throw new Error((job.label || job.urlPath) + ' 下载失败: ' + e.message);
        // 递增退避：连接抖动往往是短暂的，多给几次机会并逐步拉长间隔
        const wait = Math.min(1000 * (attempt + 1), 5000) * (0.85 + Math.random() * 0.3);
        await new Promise(r => setTimeout(r, wait));
      }
    }
    throw lastErr;
  }

  let cursor = 0, failed = null;
  async function worker() {
    while (!failed) {
      const job = jobs[cursor++];
      if (!job) return;
      try {
        await runJobWithRetry(job);
        done++;
        report(job.urlPath);
      } catch (e) {
        if (e.chunkFallback && job.file.chunked) {
          try {
            if (!job.file.fallbackDone) {
              job.file.fallbackDone = true;
              await downloadWhole(job.file);
            }
            done++;
            report(job.urlPath);
            continue;
          } catch (e2) {
            failed = new Error(job.urlPath + ' 下载失败: ' + e2.message);
            return;
          }
        }
        failed = e;
        return;
      }
    }
  }
  if (jobs.length) {
    await Promise.all(Array.from({ length: Math.min(DOWNLOAD_CONCURRENCY, jobs.length) }, worker));
  }
  if (failed) throw failed;
  onProgress({ phase: 'done', done: tasks.length, total: tasks.length, bytes, label: '资源下载完成' });
  return { files: urls.length + 4, bytes, skipped };
}

// 校验一个角色资源是否完整可用：下载中途关闭会留下 catalog/model3 但缺纹理/动作，
// 这种残缺角色若被当作“已下载”，切换时会加载到不完整资源而卡住。
// root = .../assets/azurlane-interaction （catalog 的父目录）
function isModelComplete(root, id) {
  try {
    // catalog 是可用性的前提（下载第一步写入），缺了不算完整
    const catalogPath = path.join(root, 'catalog', `${id}.json`);
    if (!fs.existsSync(catalogPath)) return false;
    const assetsRoot = path.dirname(root); // .../assets；本地文件按 URL 路径存放在其下
    const localOf = p => path.join(assetsRoot, String(p).replace(/^\/+/, ''));
    const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
    // 模型入口以 catalog.modelUrl 为准（新角色放在 assets/live2d/<id>/ 或 updates/...），回退旧约定 models/<id>/
    const modelPath = (typeof catalog?.modelUrl === 'string' && catalog.modelUrl.startsWith(A + '/'))
      ? catalog.modelUrl
      : `${A}/models/${id}/${id}.model3.json`;
    const model3Path = localOf(modelPath);
    if (!fs.existsSync(model3Path) || fs.statSync(model3Path).size === 0) return false;
    const model3 = JSON.parse(fs.readFileSync(model3Path, 'utf8'));
    const f = model3?.FileReferences || {};
    // 核心资源：Moc + 所有 Textures 必须存在且非空，缺任一即为残缺
    const required = [f.Moc, ...(Array.isArray(f.Textures) ? f.Textures : [])].filter(Boolean);
    if (!required.length) return false;
    const modelDir = modelPath.replace(/[^/]+$/, '');
    for (const ref of required) {
      // 兼容相对引用（新角色 model3 内是相对路径）与旧的绝对 /azurlane-interaction/... 引用
      const p = toAssetPath(ref, modelDir);
      if (!p) return false;
      const dest = localOf(p);
      if (!fs.existsSync(dest) || fs.statSync(dest).size === 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function installedModels(catalogRoot = path.join(__dirname, 'assets', 'azurlane-interaction', 'catalog')) {
  const roots = Array.isArray(catalogRoot) ? catalogRoot : [catalogRoot];
  const ids = new Set();
  for (const catalogDir of roots) {
    try {
      const azRoot = path.dirname(catalogDir); // .../assets/azurlane-interaction
      for (const f of fs.readdirSync(catalogDir)) {
        if (!/^[a-z0-9_]+\.json$/i.test(f)) continue;
        const id = f.replace(/\.json$/, '');
        if (isModelComplete(azRoot, id)) ids.add(id);
      }
    } catch {}
  }
  return [...ids].sort();
}

module.exports = { downloadCharacter, installedModels, isModelComplete, ROOT, A };
