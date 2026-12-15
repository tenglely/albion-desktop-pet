// 启动器：清除可能对 Electron 有害的环境变量，然后拉起 Electron 主进程。
// 普通用户直接 `npm start` 即可；本启动器仅保证在某些注入了
// ELECTRON_RUN_AS_NODE 的终端环境里也能正常运行。
const { spawn } = require('child_process');
const path = require('path');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const electronBin = path.join(__dirname, 'node_modules', 'electron', 'dist', 'electron.exe');
const child = spawn(electronBin, [__dirname], { env, stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 0));
