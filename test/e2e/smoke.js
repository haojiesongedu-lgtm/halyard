'use strict';

// 冒烟检查：能否启动 Electron 窗口、渲染进程有无报错、截一张图。

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { _electron: electron } = require('playwright-core');

const root = path.join(__dirname, '..', '..');
const electronPath = require('electron');

async function main() {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'halyard-smoke-'));
  const app = await electron.launch({
    executablePath: electronPath,
    args: [root, `--user-data-dir=${userDataDir}`],
    cwd: root,
    env: Object.assign({}, process.env, { PATH: `${process.env.PATH}` }),
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`console.error: ${msg.text()}`);
  });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(1500);

  const title = await page.title();
  const bodyText = await page.evaluate(() => document.body.innerText.slice(0, 400));
  const out = path.join(root, 'screenshots', 'smoke.png');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  await page.screenshot({ path: out });

  console.log('TITLE:', title);
  console.log('BODY:', JSON.stringify(bodyText));
  console.log('ERRORS:', JSON.stringify(errors, null, 2));
  console.log('SHOT:', out);
  console.log('USERDATA FILES:', fs.readdirSync(userDataDir).slice(0, 10));

  await app.close();
  fs.rmSync(userDataDir, { recursive: true, force: true });
}

main().catch((err) => {
  console.error('SMOKE FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
