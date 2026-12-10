'use strict';

// 安装后处理：复制前端资源，并按 Electron 的 ABI 重建原生模块（node-pty）。
// 重建失败不阻断安装：node-pty 走 N-API，多数情况下 Node 版二进制也能在 Electron 里加载，
// 但会在这里打印醒目的提示，方便启动失败时定位。

const { vendor } = require('./vendor');

async function rebuild() {
  const { rebuild: electronRebuild } = require('@electron/rebuild');
  const pkg = require('../package.json');
  const electronVersion = pkg.devDependencies.electron.replace(/^[\^~]/, '');
  await electronRebuild({
    electronVersion,
    buildPath: require('node:path').join(__dirname, '..'),
    onlyModules: ['node-pty'],
    force: true,
  });
  process.stdout.write(`[rebuild] node-pty 已按 Electron ${electronVersion} 重建\n`);
}

async function main() {
  vendor();
  process.stdout.write('[vendor] 终端前端资源已就绪\n');
  if (process.env.HALYARD_SKIP_REBUILD === '1') {
    process.stdout.write('[rebuild] 已按 HALYARD_SKIP_REBUILD=1 跳过\n');
    return;
  }
  try {
    await rebuild();
  } catch (err) {
    process.stdout.write(
      `[rebuild] 未能按 Electron ABI 重建 node-pty：${err && err.message ? err.message : err}\n` +
        '[rebuild] 如果终端无法启动，请手动执行：npx electron-rebuild -f -w node-pty\n'
    );
  }
}

main().catch((err) => {
  process.stderr.write(`[postinstall] 失败：${err && err.stack ? err.stack : err}\n`);
  process.exitCode = 1;
});
