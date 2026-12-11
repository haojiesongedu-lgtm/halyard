'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createElectronUpdater } = require('../../src/main/updater-electron');

const REPO = { owner: 'haojiesongedu-lgtm', repo: 'halyard' };
const ENV_TOKEN = 'gho_environmenttoken1234';
const LEAKY_URL = `https://user:pass@api.github.com/repos/o/r?token=ghp_testtoken0123456789`;

const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'halyard-updater-test-'));
const GH_MARKER = path.join(BIN, 'gh-was-called');
fs.writeFileSync(path.join(BIN, 'gh'), `#!/bin/sh\necho called >> "${GH_MARKER}"\nexit 0\n`);
fs.chmodSync(path.join(BIN, 'gh'), 0o755);

after(() => {
  fs.rmSync(BIN, { recursive: true, force: true });
});

/**
 * 模拟 electron-updater 6.8.11：
 * createClient 只在 feed 带 private 时才读环境变量里的 token；不带 private 也不带 token 时用公开 provider。
 */
function makeUpdater(options) {
  const opts = options || {};
  const calls = { setFeedURL: [], checkForUpdates: 0, downloadUpdate: 0, quitAndInstall: 0, providerDuringCheck: [], loggerCalls: [] };
  const listeners = new Map();
  const updater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    clientPromise: null,
    logger: {
      info: (...args) => calls.loggerCalls.push(['info', ...args]),
      warn: (...args) => calls.loggerCalls.push(['warn', ...args]),
      error: (...args) => calls.loggerCalls.push(['error', ...args]),
      debug: (...args) => calls.loggerCalls.push(['debug', ...args]),
    },
    setFeedURL(config) {
      calls.setFeedURL.push(config);
      if (opts.throwOnFeed) throw new Error('setFeedURL 失败');
      const token = config.private ? process.env.GH_TOKEN || process.env.GITHUB_TOKEN || config.token || null : null;
      this.clientPromise = Promise.resolve({ options: config, token });
    },
    on(event, handler) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(handler);
    },
    emit(event, ...args) {
      for (const handler of listeners.get(event) || []) handler(...args);
    },
    async checkForUpdates() {
      calls.checkForUpdates += 1;
      const provider = await this.clientPromise;
      calls.providerDuringCheck.push(provider);
      this.logger.info(`checking ${LEAKY_URL}`);
      return { isUpdateAvailable: opts.updateAvailable !== false, updateInfo: { version: '9.9.9' } };
    },
    async downloadUpdate() {
      calls.downloadUpdate += 1;
      this.logger.info(`downloading ${LEAKY_URL}`);
      this.emit('download-progress', { percent: 50 });
      if (opts.failDownload) throw new Error(`下载失败 ${LEAKY_URL}`);
      return ['/tmp/Halyard.zip'];
    },
    quitAndInstall() {
      calls.quitAndInstall += 1;
    },
  };
  return { updater, calls };
}

async function makeAdapter(options) {
  const opts = options || {};
  const fake = makeUpdater(opts.updater);
  const adapter = await createElectronUpdater({ repo: REPO, updater: fake.updater });
  return { adapter, updater: fake.updater, calls: fake.calls };
}

test('创建时显式配置公开 feed：只有 provider、owner、repo', async () => {
  const { adapter, calls } = await makeAdapter();
  assert.ok(adapter, '应该拿到更新器');
  assert.equal(calls.setFeedURL.length, 1, '创建时就要显式 setFeedURL，不依赖 app-update.yml');
  const feed = calls.setFeedURL[0];
  assert.deepEqual(feed, { provider: 'github', owner: 'haojiesongedu-lgtm', repo: 'halyard' });
  assert.equal('private' in feed, false);
  assert.equal('token' in feed, false);
});

test('环境变量里有 GH_TOKEN / GITHUB_TOKEN 时 feed 和 provider 仍然不带凭据', async () => {
  process.env.GH_TOKEN = ENV_TOKEN;
  process.env.GITHUB_TOKEN = ENV_TOKEN;
  try {
    const { adapter, calls } = await makeAdapter();
    await adapter.downloadUpdate();
    assert.equal(calls.setFeedURL.length, 1);
    assert.equal(JSON.stringify(calls.setFeedURL[0]).includes(ENV_TOKEN), false);
    assert.equal(calls.providerDuringCheck.length, 1);
    assert.equal(calls.providerDuringCheck[0].token, null, '公开 provider 不应该拿到任何 token');
    assert.equal(JSON.stringify(calls.providerDuringCheck[0]).includes(ENV_TOKEN), false);
  } finally {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
  }
});

test('下载不调用任何外部命令，适配器模块也不引用子进程或 gh', async () => {
  const savedPath = process.env.PATH;
  process.env.PATH = `${BIN}:${savedPath}`;
  try {
    const { adapter } = await makeAdapter();
    await adapter.downloadUpdate();
    adapter.quitAndInstall();
    assert.equal(fs.existsSync(GH_MARKER), false, 'gh 不应该被调用');
  } finally {
    process.env.PATH = savedPath;
  }

  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'updater-electron.js'), 'utf8');
  assert.equal(source.includes('child_process'), false);
  assert.equal(source.includes('execFile'), false);
  assert.equal(source.includes('GH_TOKEN'), false);
  assert.equal(source.includes('GITHUB_TOKEN'), false);
  assert.equal(source.includes('auth token'), false);
});

test('关闭自动下载和退出时自动安装，并兜住 error 事件', async () => {
  const { updater } = await makeAdapter();
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  assert.doesNotThrow(() => updater.emit('error', new Error('没有监听器就会抛')));
});

test('只有确认有可用更新才下载', async () => {
  const { adapter, calls } = await makeAdapter();
  const files = await adapter.downloadUpdate();
  assert.deepEqual(files, ['/tmp/Halyard.zip']);
  assert.equal(calls.checkForUpdates, 1);
  assert.equal(calls.downloadUpdate, 1);
});

test('没有可用更新时不下载', async () => {
  const { adapter, calls } = await makeAdapter({ updater: { updateAvailable: false } });
  await assert.rejects(() => adapter.downloadUpdate(), /没有找到可安装的更新/);
  assert.equal(calls.checkForUpdates, 1);
  assert.equal(calls.downloadUpdate, 0);
});

test('下载失败时原样抛出，不吞错', async () => {
  const { adapter, calls } = await makeAdapter({ updater: { failDownload: true } });
  await assert.rejects(() => adapter.downloadUpdate(), /下载失败/);
  assert.equal(calls.downloadUpdate, 1);
});

test('事件回调参数和日志调用里都没有凭据', async () => {
  const { adapter, calls } = await makeAdapter();
  const seen = [];
  adapter.on('error', (err) => seen.push(err));
  adapter.on('download-progress', (info) => seen.push(info));
  await adapter.downloadUpdate();

  assert.ok(seen.length >= 1, '回调应该被调用过');
  const text = seen
    .map((item) => (item instanceof Error ? `${item.message}\n${item.stack}` : JSON.stringify(item)))
    .join('\n');
  assert.equal(text.includes('ghp_testtoken0123456789'), false, `回调参数里出现了凭据：${text}`);
  assert.equal(text.includes('user:pass'), false);

  assert.equal(calls.loggerCalls.length, 0, '更新器日志必须整体静音');
});

test('quitAndInstall 不依赖 provider 状态', async () => {
  const { adapter, updater, calls } = await makeAdapter();
  await adapter.downloadUpdate();
  updater.clientPromise = null;
  adapter.quitAndInstall();
  assert.equal(calls.quitAndInstall, 1);
});

test('没有仓库信息时返回 null', async () => {
  const adapter = await createElectronUpdater({ updater: makeUpdater().updater });
  assert.equal(adapter, null);
});

test('配置 feed 失败时返回 null，由上层退回下载入口', async () => {
  const adapter = await createElectronUpdater({ repo: REPO, updater: makeUpdater({ throwOnFeed: true }).updater });
  assert.equal(adapter, null);
});
