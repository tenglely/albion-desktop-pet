// 下载阿尔比恩·香气来朱阁 (aerbien_3) 的全部资源到本地，保持 R2 上的路径结构。
import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'https://pub-2fce895fa94641b3af8247bf22456ca2.r2.dev';
const OUT = path.resolve('assets');
const A = '/azurlane-interaction';

function localPath(urlPath) {
  return path.join(OUT, urlPath.replace(/^\//, ''));
}

async function download(urlPath, label) {
  const dest = localPath(urlPath);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
    console.log('SKIP', label || urlPath);
    return;
  }
  const url = ROOT + urlPath;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(dest, buf);
      console.log('OK  ', (buf.length / 1048576).toFixed(2) + 'MB', label || urlPath);
      return;
    } catch (e) {
      console.log('RETRY', attempt + 1, label || urlPath, e.message);
      if (attempt === 2) throw e;
      await new Promise(r => setTimeout(r, 800));
    }
  }
}

const getJson = async (urlPath) => JSON.parse(fs.readFileSync(localPath(urlPath), 'utf8'));

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  // 1) 三个配置 JSON
  const configPaths = [
    `${A}/catalog/aerbien_3.json`,
    `${A}/animators/aerbien_3.json`,
    `${A}/model-audio/aerbien_3.json`,
  ];
  for (const p of configPaths) await download(p);

  // 2) 模型文件：model3 + 引用的 moc3 / textures / physics / 全部 motion
  const model3Path = `${A}/models/aerbien_3/aerbien_3.model3.json`;
  await download(model3Path);
  const model3 = await getJson(model3Path);
  const f = model3.FileReferences;
  const modelFiles = new Set([f.Moc, ...f.Textures, f.Physics].filter(Boolean));
  for (const group of Object.values(f.Motions || {})) for (const c of group) if (c.File) modelFiles.add(c.File);
  for (const p of modelFiles) await download(p);

  // 3) 语音：catalog.voice.activeClips（皮肤语音，含互动 touch/home 等）
  const catalog = await getJson(`${A}/catalog/aerbien_3.json`);
  const clips = catalog.voice?.activeClips || [];
  const seen = new Set();
  for (const clip of clips) {
    if (!clip.url || seen.has(clip.url)) continue;
    seen.add(clip.url);
    await download(clip.url, `${clip.name} (${clip.cue})`);
  }

  // 4) 音效（按钮/互动 se，从 model-audio 的 soundBanks 里挑 skininteractive / se-skin）
  const audio = await getJson(`${A}/model-audio/aerbien_3.json`);
  const seSeen = new Set();
  for (const bankName of ['se-skin', 'se-skininteractive']) {
    for (const clip of audio.soundBanks?.[bankName] || []) {
      if (!clip.url || seSeen.has(clip.url)) continue;
      seSeen.add(clip.url);
      await download(clip.url, `${bankName}:${clip.name}`);
    }
  }

  console.log('\nDONE. total files:', countFiles(OUT), 'total MB:', (dirSize(OUT) / 1048576).toFixed(1));
}
function countFiles(dir) {
  let n = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) n += countFiles(p); else n++;
  }
  return n;
}
function dirSize(dir) {
  let s = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) s += dirSize(p); else s += fs.statSync(p).size;
  }
  return s;
}
main().catch(e => { console.error('FATAL', e); process.exit(1); });
