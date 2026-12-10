'use strict';

// 打包成 macOS 应用：build/Halyard-darwin-<arch>/Halyard.app
// 用法：node scripts/build.js [--arch=arm64|x64]

const fs = require('node:fs');
const path = require('node:path');
const { packager } = require('@electron/packager');
const { makeIcon } = require('./make-icon');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

function archArg() {
  const hit = process.argv.find((arg) => arg.startsWith('--arch='));
  return hit ? hit.slice('--arch='.length) : process.arch;
}

async function main() {
  const out = path.join(ROOT, 'build');
  fs.mkdirSync(out, { recursive: true });
  const icon = makeIcon(path.join(out, 'icon'));

  const paths = await packager({
    dir: ROOT,
    out,
    name: 'Halyard',
    executableName: 'Halyard',
    platform: 'darwin',
    arch: archArg(),
    appVersion: pkg.version,
    overwrite: true,
    prune: true,
    // node-pty 的 .node 和 spawn-helper 必须留在 asar 外面才能被加载和执行
    asar: { unpack: '**/node_modules/node-pty/**' },
    icon,
    ignore: [
      /^\/build($|\/)/,
      /^\/dist($|\/)/,
      /^\/out($|\/)/,
      /^\/screenshots($|\/)/,
      /^\/test($|\/)/,
      /^\/scripts($|\/)/,
      /^\/\.toolchain($|\/)/,
      /^\/\.git($|\/)/,
      /^\/\.gitignore$/,
      /^\/README\.md$/,
    ],
  });

  for (const dir of paths) {
    const app = path.join(dir, 'Halyard.app');
    process.stdout.write(`已打包：${app}\n`);
    process.stdout.write(`启动：open "${app}"\n`);
  }
}

main().catch((err) => {
  process.stderr.write(`打包失败：${err && err.message ? err.message : err}\n`);
  process.exit(1);
});
