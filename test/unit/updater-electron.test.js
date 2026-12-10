'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createElectronUpdater } = require('../../src/main/updater-electron');

const REPO = { owner: 'haojiesongedu-lgtm', repo: 'halyard' };
const TOKEN = 'ghp_testtoken0123456789';
const ENV_TOKEN = 'gho_environmenttoken1234';
const LEAKY_URL = `https://user:pass@api.github.com/repos/o/r?token=${TOKEN}`;

const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'halyard-updater-test-'));
fs.writeFileSync(path.join(BIN, 'gh'), '#!/bin/sh\nexit 0\n');
fs.chmodSync(path.join(BIN, 'gh'), 0o755);

after(() => {
  fs.rmSync(BIN, { recursive: true, force: true });
});

function makeRun(options) {
  const opts = options || {};
  const calls = [];
  const run = async (command, args) => {
    calls.push({ command, args });
    if (args[0] === 'auth' && args[1] === 'status') {
      return { code: opts.loggedIn === false ? 1 : 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'auth' && args[1] === 'token') {
      if (opts.token === false) return { code: 1, stdout: '', stderr: 'not logged in' };
      return { code: 0, stdout: `${TOKEN}\n`, stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unknown' };
  };
  return { run, calls };
}

/** 模拟 electron-updater 6.8.11：setFeedURL 把 provider 存进 clientPromise，checkForUpdates 存 updateInfoAndProvider。 */
function makeUpdater(options) {
  const opts = options || {};
  const calls = { setFeedURL: [], checkForUpdates: 0, downloadUpdate: 0, quitAndInstall: 0, feedDuringDownload: [], loggerCalls: [] };
  const listeners = new Map();
  const updater = {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    clientPromise: null,
    updateInfoAndProvider: null,
    checkForUpdatesPromise: null,
    downloadPromise: null,
    logger: {
      info: (...args) => calls.loggerCalls.push(['info', ...args]),
      warn: (...args) => calls.loggerCalls.push(['warn', ...args]),
      error: (...args) => calls.loggerCalls.push(['error', ...args]),
      debug: (...args) => calls.loggerCalls.push(['debug', ...args]),
    },
    setFeedURL(config) {
      calls.setFeedURL.push(config);
      // createClient 的行为：private 时优先用环境变量里的 token。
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
      this.updateInfoAndProvider = { info: { version: '9.9.9', files: [] }, provider };
      this.logger.info(`checking ${LEAKY_URL}`);
      return { isUpdateAvailable: opts.updateAvailable !== false, updateInfo: { version: '9.9.9' } };
    },
    async downloadUpdate() {
      calls.downloadUpdate += 1;
      const { provider } = this.updateInfoAndProvider;
      calls.feedDuringDownload.push(provider);
      this.logger.info(`downloading ${LEAKY_URL}`);
      this.emit('download-progress', { percent: 50 });
      this.emit('error', new Error(`下载失败 ${LEAKY_URL}`));
      if (opts.failDownload) throw new Error(`下载失败 ${LEAKY_URL}`);
      return ['/tmp/Halyard.zip'];
    },
    quitAndInstall() {
      calls.quitAndInstall += 1;
    },
  };
  return { updater, calls };
}

/** 深扫自有属性和已 resolve 的 promise，找凭据字符串。 */
async function deepScan(root, needles) {
  const seen = new WeakSet();
  const hits = [];
  async function walk(value, at) {
    if (typeof value === 'string') {
      for (const needle of needles) if (value.includes(needle)) hits.push(`${at} → ${needle}`);
      return;
    }
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) return;
    if (seen.has(value)) return;
    seen.add(value);
    if (typeof value.then === 'function') {
      let resolved;
      try {
        resolved = await value;
      } catch (err) {
        return;
      }
      await walk(resolved, `${at}<promise>`);
      return;
    }
    const keys = Object.getOwnPropertyNames(value).concat(Object.getOwnPropertySymbols(value));
    for (const key of keys) {
      let item;
      try {
        item = value[key];
      } catch (err) {
        continue;
      }
      await walk(item, `${at}.${String(key)}`);
    }
  }
  await walk(root, 'updater');
  return hits;
}

async function makeAdapter(options) {
  const opts = options || {};
  const runner = makeRun(opts.run);
  const fake = makeUpdater(opts.updater);
  const adapter = await createElectronUpdater({
    repo: REPO,
    pathEnv: BIN,
    run: runner.run,
    updater: fake.updater,
  });
  return { adapter, run: runner, updater: fake.updater, calls: fake.calls };
}

test('创建时只确认 gh 已登录，不读凭据，也不配置 feed', async () => {
  const { adapter, run, calls } = await makeAdapter();
  assert.ok(adapter, '已登录时应该拿到更新器');
  assert.deepEqual(run.calls.map((item) => item.args), [['auth', 'status']]);
  assert.equal(calls.setFeedURL.length, 0, '创建时不应该把凭据交给更新器');
});

test('gh 没登录时返回 null，退回下载入口', async () => {
  const { adapter, run, calls } = await makeAdapter({ run: { loggedIn: false } });
  assert.equal(adapter, null);
  assert.deepEqual(run.calls.map((item) => item.args), [['auth', 'status']]);
  assert.equal(calls.setFeedURL.length, 0);
});

test('PATH 里没有 gh 时返回 null', async () => {
  const adapter = await createElectronUpdater({
    repo: REPO,
    pathEnv: path.join(BIN, 'missing'),
    run: async () => ({ code: 0, stdout: '', stderr: '' }),
    updater: makeUpdater().updater,
  });
  assert.equal(adapter, null);
});

test('下载进行中 feed 带凭据；成功收尾后更新器里找不到凭据', async () => {
  process.env.GH_TOKEN = ENV_TOKEN;
  try {
    const { adapter, updater, calls } = await makeAdapter();
    const files = await adapter.downloadUpdate();
    assert.deepEqual(files, ['/tmp/Halyard.zip']);
    assert.equal(calls.feedDuringDownload.length, 1);
    assert.equal(calls.feedDuringDownload[0].token, TOKEN, '操作中应该用 gh 登录里的凭据，而不是环境变量里的');
    assert.deepEqual(await deepScan(updater, [TOKEN, ENV_TOKEN]), []);
    assert.deepEqual(await deepScan(adapter, [TOKEN, ENV_TOKEN]), []);
    assert.equal(process.env.GH_TOKEN, ENV_TOKEN, '环境变量要原样恢复');
  } finally {
    delete process.env.GH_TOKEN;
  }
});

test('下载失败收尾后更新器里同样找不到凭据', async () => {
  const { adapter, updater, calls } = await makeAdapter({ updater: { failDownload: true } });
  await assert.rejects(() => adapter.downloadUpdate(), /下载失败/);
  assert.equal(calls.downloadUpdate, 1);
  assert.deepEqual(await deepScan(updater, [TOKEN]), []);
  assert.deepEqual(await deepScan(adapter, [TOKEN]), []);
});

test('事件回调参数和日志调用里都没有凭据', async () => {
  const { adapter, calls } = await makeAdapter();
  const seen = [];
  adapter.on('error', (err) => seen.push(err));
  adapter.on('download-progress', (info) => seen.push(info));
  await adapter.downloadUpdate();

  assert.ok(seen.length >= 2, '回调应该被调用过');
  const text = seen
    .map((item) => (item instanceof Error ? `${item.message}\n${item.stack}` : JSON.stringify(item)))
    .join('\n');
  assert.equal(text.includes(TOKEN), false, `回调参数里出现了凭据：${text}`);
  assert.equal(text.includes('user:pass'), false);

  assert.equal(calls.loggerCalls.length, 0, '更新器日志必须整体静音');
});

test('清掉凭据之后 quitAndInstall 仍然可用', async () => {
  const { adapter, updater, calls } = await makeAdapter();
  await adapter.downloadUpdate();
  adapter.quitAndInstall();
  assert.equal(calls.quitAndInstall, 1);
  assert.deepEqual(await deepScan(updater, [TOKEN]), []);
});

test('下次下载重新读凭据', async () => {
  const { adapter, run, calls } = await makeAdapter();
  await adapter.downloadUpdate();
  await adapter.downloadUpdate();
  const tokenCalls = run.calls.filter((item) => item.args[1] === 'token');
  assert.equal(tokenCalls.length, 2, '每次下载都要重新读一次');
  assert.equal(calls.feedDuringDownload.length, 2);
  assert.equal(calls.feedDuringDownload[1].token, TOKEN);
});

test('下载时读不到凭据：抛错，不碰更新器', async () => {
  const { adapter, calls } = await makeAdapter({ run: { token: false } });
  await assert.rejects(() => adapter.downloadUpdate(), (err) => err.code === 'UPDATE_CREDENTIALS_UNAVAILABLE');
  assert.equal(calls.checkForUpdates, 0);
  assert.equal(calls.downloadUpdate, 0);
  assert.equal(calls.setFeedURL.length, 0);
});

test('没有仓库信息时返回 null', async () => {
  const adapter = await createElectronUpdater({ pathEnv: BIN, run: async () => ({ code: 0, stdout: '', stderr: '' }) });
  assert.equal(adapter, null);
});
