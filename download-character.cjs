// 通用碧蓝航线 Live2D 角色资源下载器（主进程用）。
// 参考 _download_assets.mjs，改为接受任意 model id 并回报进度。
const fs = require('fs');
const path = require('path');

const ROOT = 'https://pub-2fce895fa94641b3af8247bf22456ca2.r2.dev';
const A = '/azurlane-interaction';

function localPath(rootOut, urlPath) {
  const rel = String(urlPath).replace(/^\/+/, '');
  const dest = path.join(rootOut, rel);
  if (!dest.startsWith(rootOut + path.sep)) throw new Error('非法资源路径: ' + urlPath);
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

// 探测文件大小与是否带 Content-Encoding。
// 注意：r2.dev 会对部分文件（如 .moc3）返回 gzip 编码，此时 Range 分片的是压缩后的字节流，
// 不能直接拼接还原原文件，这类文件必须整文件下载（交给 fetch 自动解压）。
async function probeFile(urlPath) {
  try {
    const res = await fetch(ROOT + urlPath, { method: 'HEAD', signal: AbortSignal.timeout(30000) });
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
    const res = await fetchRetry(ROOT + urlPath, { timeout: 120000, tries: 6 });
    if (!res.ok) {
      if (optional && res.status === 404) return null;
      throw new Error('读取配置失败 ' + urlPath + ' HTTP ' + res.status);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    writeAtomic(dest, buf);
    bytes += buf.length; configDone++;
    onProgress({ phase: 'prepare', done: configDone, total: 4, bytes, label: urlPath });
    return JSON.parse(buf.toString('utf8'));
  }

  onProgress({ phase: 'prepare', done: 0, total: 0, bytes: 0, label: '读取角色配置' });
  const configPaths = [
    `${A}/catalog/${id}.json`,
    `${A}/animators/${id}.json`,
    `${A}/model-audio/${id}.json`,
    `${A}/models/${id}/${id}.model3.json`,
  ];
  // 四个配置互不依赖，并行获取（省掉 3 次串行延迟）
  const [catalog, animators, audio, model3] = await Promise.all([
    fetchJson(configPaths[0], false),
    fetchJson(configPaths[1], true),
    fetchJson(configPaths[2], true),
    fetchJson(configPaths[3], false),
  ]);
  if (!catalog?.interaction?.hitAreas?.length) throw new Error('该角色无可用互动配置（可能不受桌宠支持）');

  const urls = collectUrls(model3, catalog, audio).filter(p => String(p).startsWith(A + '/'));

  // 本地已完整存在的文件直接跳过
  const pending = [];
  for (const urlPath of urls) {
    const dest = localPath(OUT, urlPath);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) { skipped++; continue; }
    pending.push({ urlPath, dest });
  }

  // 贴图（png）通常占一半以上体积且不会被 CDN 压缩：先并行探测大小，大文件切分片并行拉取
  const chunkable = pending.filter(f => /\.png$/i.test(f.urlPath));
  const probes = await Promise.all(chunkable.map(f => probeFile(f.urlPath)));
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
    const res = await fetchRetry(ROOT + file.urlPath, { timeout: 180000, tries: 6 });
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
    const res = await fetchRetry(ROOT + job.urlPath, { headers, timeout: 120000, tries: 1 });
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
    if (!fs.existsSync(path.join(root, 'catalog', `${id}.json`))) return false;
    const model3Path = path.join(root, 'models', id, `${id}.model3.json`);
    if (!fs.existsSync(model3Path)) return false;
    const model3 = JSON.parse(fs.readFileSync(model3Path, 'utf8'));
    const f = model3?.FileReferences || {};
    // 核心资源：Moc + 所有 Textures 必须存在且非空，缺任一即为残缺
    const required = [f.Moc, ...(Array.isArray(f.Textures) ? f.Textures : [])].filter(Boolean);
    if (!required.length) return false;
    // ref 形如 /azurlane-interaction/assets/live2d/...，拼到 root 的父层(assets)即为真实路径
    const assetsRoot = path.dirname(root);
    for (const ref of required) {
      if (typeof ref !== 'string' || !ref.startsWith(A + '/')) return false;
      const dest = path.join(assetsRoot, ref.replace(/^\/+/, ''));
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
