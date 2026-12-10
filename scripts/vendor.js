'use strict';

// 把渲染进程需要的终端前端资源从 node_modules 复制到 src/renderer/vendor/，
// 这样开发模式和打包后的 .app 都能用同一套相对路径加载，且不需要网络。

const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const target = path.join(root, 'src', 'renderer', 'vendor');

const ASSETS = [
  { from: 'node_modules/@xterm/xterm/lib/xterm.js', to: 'xterm.js' },
  { from: 'node_modules/@xterm/xterm/css/xterm.css', to: 'xterm.css' },
  { from: 'node_modules/@xterm/addon-fit/lib/addon-fit.js', to: 'addon-fit.js' },
];

function vendor() {
  fs.mkdirSync(target, { recursive: true });
  for (const asset of ASSETS) {
    const src = path.join(root, asset.from);
    if (!fs.existsSync(src)) {
      throw new Error(`缺少前端资源：${asset.from}（先执行 npm install）`);
    }
    fs.copyFileSync(src, path.join(target, asset.to));
  }
  return ASSETS.map((a) => a.to);
}

module.exports = { vendor };

if (require.main === module) {
  const files = vendor();
  process.stdout.write(`[vendor] 已复制 ${files.join(', ')}\n`);
}
