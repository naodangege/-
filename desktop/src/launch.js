// 启动器：清除父进程可能带入的 ELECTRON_RUN_AS_NODE 环境变量，避免 Electron 退化成普通 Node
const { spawn } = require('child_process');
const path = require('path');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const electronExe = path.join(__dirname, 'node_modules', 'electron', 'dist', 'electron.exe');
// 游戏占用显卡时 GPU 进程会崩溃，用 SwiftShader 软件渲染 + 关闭沙箱绕开
const args = [
  __dirname,
  '--no-sandbox',
  '--disable-gpu-sandbox',
  '--disable-gpu',
  '--disable-gpu-compositing',
  '--disable-dev-shm-usage'
];
const child = spawn(electronExe, args, { env, stdio: 'inherit', windowsHide: false });

child.on('error', (e) => console.error('启动失败:', e.message));
child.on('exit', (code) => process.exit(code || 0));
