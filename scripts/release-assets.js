'use strict';

// 把打包好的应用压成 electron-updater 需要的发布资产：
//   dist/Halyard-<version>-mac-<arch>.zip
//   dist/latest-mac.yml
// 用法：node scripts/release-assets.js [--arch=arm64|x64]
// 只做压缩和生成清单，不签名、不公证、不联网、不接触任何凭据。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

function archArg() {
  const hit = process.argv.find((arg) => arg.startsWith('--arch='));
  return hit ? hit.slice('--arch='.length) : process.arch;
}

function main() {
  const arch = archArg();
  const app = path.join(ROOT, 'build', `Halyard-darwin-${arch}`, 'Halyard.app');
  if (!fs.existsSync(app)) {
    throw new Error(`找不到 ${app}，先执行 npm run build -- --arch=${arch}`);
  }

  const out = path.join(ROOT, 'dist');
  fs.mkdirSync(out, { recursive: true });

  const zipName = `Halyard-${pkg.version}-mac-${arch}.zip`;
  const zipPath = path.join(out, zipName);
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath);
  // ditto 保留资源分支和扩展属性；electron-updater 解压后要能直接替换 .app
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zipPath], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });

  const bytes = fs.readFileSync(zipPath);
  const sha512 = crypto.createHash('sha512').update(bytes).digest('base64');

  const yml = [
    `version: ${pkg.version}`,
    'files:',
    `  - url: ${zipName}`,
    `    sha512: ${sha512}`,
    `    size: ${bytes.length}`,
    `path: ${zipName}`,
    `sha512: ${sha512}`,
    `releaseDate: '${new Date().toISOString()}'`,
    '',
  ].join('\n');
  const ymlPath = path.join(out, 'latest-mac.yml');
  fs.writeFileSync(ymlPath, yml);

  process.stdout.write(`已生成：${zipPath}（${bytes.length} 字节）\n`);
  process.stdout.write(`已生成：${ymlPath}\n`);
  process.stdout.write(`把这两个文件上传到 ${pkg.version} 的 Release 资产里。\n`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`生成发布资产失败：${err && err.message ? err.message : err}\n`);
  process.exit(1);
}
