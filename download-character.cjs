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
  for (const bank of ['se-skin', 'se-skininteractive']) {
    for (const clip of audio?.soundBanks?.[bank] || []) if (clip?.url) files.add(clip.url);
  }
  return [...files];
}

/**
 * 下载一个角色的全部资源。
 * @param {string} id 模型 id（如 aerbien_3）
 * @param {(p:{phase:string,done:number,total:number,bytes:number,label:string})=>void} onProgress
 * @returns {Promise<{files:number,bytes:number,skipped:number}>}
 */
async function downloadCharacter(id, onProgress = () => {}, outRoot) {
  if (!/^[a-z0-9_]+$/i.test(id)) throw new Error('非法角色 id: ' + id);
  // 正式版资源在只读 asar 内，必须写到可写的 userData 目录
  const OUT = outRoot || path.join(__dirname, 'assets');
  fs.mkdirSync(OUT, { recursive: true });

  let done = 0, bytes = 0, skipped = 0;
  const tasks = [];
  const report = (label) => onProgress({ phase: 'download', done, total: tasks.length, bytes, label });

  async function fetchJson(urlPath, optional) {
    const dest = localPath(OUT, urlPath);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
      skipped++;
      return JSON.parse(fs.readFileSync(dest, 'utf8'));
    }
    const res = await fetch(ROOT + urlPath);
    if (!res.ok) {
      if (optional && res.status === 404) return null;
      throw new Error('读取配置失败 ' + urlPath + ' HTTP ' + res.status);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    bytes += buf.length; done++;
    report(urlPath);
    return JSON.parse(buf.toString('utf8'));
  }

  async function downloadFile(urlPath, label) {
    const dest = localPath(OUT, urlPath);
    if (fs.existsSync(dest) && fs.statSync(dest).size > 0) { skipped++; done++; report(label || urlPath); return; }
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(ROOT + urlPath, { signal: AbortSignal.timeout(120000) });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const buf = Buffer.from(await res.arrayBuffer());
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, buf);
        bytes += buf.length; done++;
        report(label || urlPath);
        return;
      } catch (e) {
        lastErr = e;
        if (attempt === 2) throw new Error((label || urlPath) + ' 下载失败: ' + e.message);
        await new Promise(r => setTimeout(r, 800));
      }
    }
    throw lastErr;
  }

  onProgress({ phase: 'prepare', done: 0, total: 0, bytes: 0, label: '读取角色配置' });
  const configPaths = [
    `${A}/catalog/${id}.json`,
    `${A}/animators/${id}.json`,
    `${A}/model-audio/${id}.json`,
    `${A}/models/${id}/${id}.model3.json`,
  ];
  const [catalog, animators, audio, model3] = [
    await fetchJson(configPaths[0], false),
    await fetchJson(configPaths[1], true),
    await fetchJson(configPaths[2], true),
    await fetchJson(configPaths[3], false),
  ];
  if (!catalog?.interaction?.hitAreas?.length) throw new Error('该角色无可用互动配置（可能不受桌宠支持）');

  const urls = collectUrls(model3, catalog, audio).filter(p => String(p).startsWith(A + '/'));
  tasks.push(...urls);
  onProgress({ phase: 'download', done: 0, total: urls.length, bytes, label: `准备下载 ${urls.length} 个资源` });
  for (const urlPath of urls) await downloadFile(urlPath);
  onProgress({ phase: 'done', done: urls.length, total: urls.length, bytes, label: '资源下载完成' });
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
