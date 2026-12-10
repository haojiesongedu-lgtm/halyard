'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { UpdateService } = require('../../src/main/updates');

const REPO = { owner: 'haojiesongedu-lgtm', repo: 'halyard' };
const CURRENT = '0.1.1';

function release(overrides) {
  return Object.assign(
    {
      tag_name: 'v0.2.0',
      name: 'Halyard v0.2.0',
      body: '修复了登录跳转，并新增更新检查。',
      published_at: '2026-12-11T10:00:00Z',
      html_url: 'https://github.com/haojiesongedu-lgtm/halyard/releases/tag/v0.2.0',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: 'Halyard-0.2.0-mac-arm64.zip',
          size: 2048,
          browser_download_url:
            'https://github.com/haojiesongedu-lgtm/halyard/releases/download/v0.2.0/Halyard-0.2.0-mac-arm64.zip',
        },
      ],
    },
    overrides || {}
  );
}

function okTransport(releases) {
  return { kind: 'test', fetchReleases: async () => ({ ok: true, releases }) };
}

function failTransport(status, extra) {
  return {
    kind: 'test',
    fetchReleases: async () => Object.assign({ ok: false, status, message: `${status} 的提示`, detail: `${status} 的细节` }, extra || {}),
  };
}

function fakeUpdater() {
  const handlers = new Map();
  const calls = { downloadUpdate: 0, quitAndInstall: 0 };
  return {
    calls,
    on(event, handler) {
      handlers.set(event, handler);
    },
    emit(event, payload) {
      const handler = handlers.get(event);
      if (handler) handler(payload);
    },
    async downloadUpdate() {
      calls.downloadUpdate += 1;
    },
    quitAndInstall() {
      calls.quitAndInstall += 1;
    },
  };
}

function newService(overrides) {
  const created = { updaters: 0, beforeInstall: 0 };
  const updater = fakeUpdater();
  const options = Object.assign(
    {
      currentVersion: CURRENT,
      repo: REPO,
      transport: okTransport([release()]),
      packaged: true,
      background: false,
      probeSignature: async () => ({ signed: true, reason: 'ok', detail: '', teamId: 'ABCDE12345', developerId: true }),
      createUpdater: async () => {
        created.updaters += 1;
        return updater;
      },
      listRunningSessions: () => [{ id: 's1', title: '终端', kind: 'shell', worktreePath: '/tmp/repo' }],
      beforeInstall: async () => {
        created.beforeInstall += 1;
      },
    },
    overrides || {}
  );
  const service = new UpdateService(options);
  return { service, updater, created };
}

/* ---------------- 检查状态 ---------------- */

test('有新版本时给出版本号、更新说明和发布日期', async () => {
  const { service } = newService();
  const state = await service.check({ manual: true });
  assert.equal(state.status, 'available');
  assert.equal(state.manual, true);
  assert.equal(state.currentVersion, CURRENT);
  assert.equal(state.latest.version, '0.2.0');
  assert.equal(state.latest.notes, '修复了登录跳转，并新增更新检查。');
  assert.equal(state.latest.publishedAt, '2026-12-11T10:00:00Z');
  assert.match(state.message, /0\.2\.0/);
});

test('相同版本算已是最新', async () => {
  const { service } = newService({ transport: okTransport([release({ tag_name: 'v0.1.1' })]) });
  const state = await service.check({ manual: true });
  assert.equal(state.status, 'up-to-date');
  assert.match(state.message, /已是最新/);
});

test('比当前旧的版本不提示', async () => {
  const { service } = newService({ transport: okTransport([release({ tag_name: 'v0.1.0' })]) });
  const state = await service.check({ manual: true });
  assert.equal(state.status, 'up-to-date');
  assert.equal(state.latest.version, '0.1.0');
});

test('版本号按语义比较：0.1.10 比 0.1.9 新', async () => {
  const { service } = newService({
    currentVersion: '0.1.9',
    transport: okTransport([release({ tag_name: 'v0.1.9' }), release({ tag_name: 'v0.1.10' })]),
  });
  const state = await service.check({ manual: true });
  assert.equal(state.status, 'available');
  assert.equal(state.latest.version, '0.1.10');
});

test('仓库没有 Release 时如实说明', async () => {
  const { service } = newService({ transport: okTransport([]) });
  const state = await service.check({ manual: true });
  assert.equal(state.status, 'no-release');
  assert.equal(state.latest, null);
  assert.match(state.message, /还没有发布过正式版本/);
});

test('只有草稿和预发布时也如实说明', async () => {
  const { service } = newService({
    transport: okTransport([release({ draft: true }), release({ tag_name: 'v0.3.0-beta.1', prerelease: true })]),
  });
  const state = await service.check({ manual: true });
  assert.equal(state.status, 'no-release');
  assert.match(state.detail, /草稿|预发布/);
});

for (const status of ['no-gh', 'not-authenticated', 'no-access', 'failed']) {
  test(`传输返回 ${status} 时状态和提示都保留下来`, async () => {
    const { service } = newService({ transport: failTransport(status) });
    const state = await service.check({ manual: true });
    assert.equal(state.status, status);
    assert.equal(state.latest, null);
    assert.equal(state.message, `${status} 的提示`);
    assert.equal(state.detail, `${status} 的细节`);
  });
}

test('传输抛错时归为检查失败，不会静默', async () => {
  const { service } = newService({
    transport: {
      kind: 'test',
      fetchReleases: async () => {
        throw new Error('网络断了');
      },
    },
  });
  const state = await service.check({ manual: true });
  assert.equal(state.status, 'failed');
  assert.match(state.detail, /网络断了/);
});

test('检查中状态可见', async () => {
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const { service } = newService({
    transport: { kind: 'test', fetchReleases: () => gate },
  });
  const pending = service.check({ manual: true });
  assert.equal(service.state().status, 'checking');
  assert.match(service.state().message, /正在检查/);
  releaseGate({ ok: true, releases: [] });
  await pending;
  assert.equal(service.state().status, 'no-release');
});

/* ---------------- 安装路径门控 ---------------- */

const UNSIGNED_PROBES = [
  { name: '未签名', probe: { signed: false, reason: 'verify-failed', detail: 'code object is not signed at all' }, text: /没有通过签名校验/ },
  { name: 'ad-hoc 签名', probe: { signed: false, adHoc: true, reason: 'ad-hoc', detail: '应用是 ad-hoc 签名' }, text: /ad-hoc/ },
  { name: '没有团队标识', probe: { signed: false, reason: 'no-team', detail: '签名里没有团队标识' }, text: /团队标识/ },
  {
    name: '不是 Developer ID 签名',
    probe: { signed: false, reason: 'no-developer-id', developerId: false, detail: '签名链里没有 Developer ID Application' },
    text: /Developer ID/,
  },
  { name: '探测失败', probe: { signed: false, reason: 'probe-failed', detail: 'codesign 不可用' }, text: /无法确认应用签名/ },
];

for (const item of UNSIGNED_PROBES) {
  test(`${item.name}时更新器不被创建也不被调用，只提供下载入口`, async () => {
    const { service, updater, created } = newService({ probeSignature: async () => item.probe });
    const state = await service.check({ manual: true });
    assert.equal(state.status, 'available');
    assert.equal(state.install.mode, 'download');
    assert.match(state.install.reason, item.text);
    assert.equal(state.install.detail, item.probe.detail);

    await assert.rejects(() => service.download(), (err) => err.code === 'UPDATE_INSTALL_UNAVAILABLE');
    await assert.rejects(() => service.install({ confirmed: true }), (err) => err.code === 'UPDATE_INSTALL_UNAVAILABLE');

    assert.equal(created.updaters, 0, '更新器不应该被创建');
    assert.equal(updater.calls.downloadUpdate, 0, '不应该下载');
    assert.equal(updater.calls.quitAndInstall, 0, '不应该安装或重启');
    assert.equal(created.beforeInstall, 0, '不应该走退出流程');
  });
}

test('探测说已签名但签名链里没有 Developer ID 时仍然退回下载入口', async () => {
  const { service, updater, created } = newService({
    probeSignature: async () => ({ signed: true, reason: 'ok', detail: '', teamId: 'ABCDE12345', developerId: false }),
  });
  await service.prepare();
  const state = service.state();
  assert.equal(state.install.mode, 'download');
  assert.match(state.install.reason, /Developer ID/);
  await assert.rejects(() => service.download(), (err) => err.code === 'UPDATE_INSTALL_UNAVAILABLE');
  assert.equal(created.updaters, 0);
  assert.equal(updater.calls.downloadUpdate, 0);
});

test('从源码运行时不探测签名，也不创建更新器', async () => {
  let probes = 0;
  const { service, created } = newService({
    packaged: false,
    probeSignature: async () => {
      probes += 1;
      return { signed: true, reason: 'ok', detail: '' };
    },
  });
  await service.prepare();
  const state = service.state();
  assert.equal(state.install.mode, 'download');
  assert.match(state.install.reason, /源码/);
  assert.equal(probes, 0);
  await assert.rejects(() => service.download(), (err) => err.code === 'UPDATE_INSTALL_UNAVAILABLE');
  assert.equal(created.updaters, 0);
});

test('签名探测抛错时按未签名处理', async () => {
  const { service, created } = newService({
    probeSignature: async () => {
      throw new Error('codesign 崩了');
    },
  });
  await service.prepare();
  assert.equal(service.state().install.mode, 'download');
  assert.equal(created.updaters, 0);
});

test('没有配置更新器时退回下载入口', async () => {
  const { service } = newService({ createUpdater: null });
  await service.prepare();
  assert.equal(service.state().install.mode, 'download');
  assert.match(service.state().install.reason, /更新器不可用/);
});

test('注入「已签名」探测结果时才走更新器路径', async () => {
  const { service, updater } = newService();
  await service.prepare();
  const state = service.state();
  assert.equal(state.install.mode, 'updater');
  assert.equal(state.install.reason, '');

  await service.check({ manual: true });
  const downloaded = await service.download();
  assert.equal(downloaded.ok, true);
  assert.equal(updater.calls.downloadUpdate, 1);
  assert.equal(service.state().download.state, 'downloading');
});

test('下载进度和下载完成会反映到状态里', async () => {
  const { service, updater } = newService();
  await service.prepare();
  await service.check({ manual: true });
  await service.download();
  updater.emit('download-progress', { percent: 42.4 });
  assert.equal(service.state().download.state, 'downloading');
  assert.equal(service.state().download.percent, 42);
  updater.emit('update-downloaded', {});
  assert.equal(service.state().download.state, 'downloaded');
  assert.match(service.state().download.message, /确认后才会安装/);
});

test('下载失败时状态如实记录，不会安装', async () => {
  const { service, updater } = newService();
  await service.prepare();
  await service.check({ manual: true });
  updater.downloadUpdate = async () => {
    throw new Error('磁盘满了');
  };
  await assert.rejects(() => service.download(), (err) => err.code === 'UPDATE_DOWNLOAD_FAILED');
  assert.equal(service.state().download.state, 'failed');
  assert.match(service.state().download.message, /磁盘满了/);
  await assert.rejects(() => service.install({ confirmed: true }), (err) => err.code === 'UPDATE_NOT_DOWNLOADED');
  assert.equal(updater.calls.quitAndInstall, 0);
});

test('下载失败的原始文本在显示前脱敏', async () => {
  const { service, updater } = newService();
  await service.prepare();
  await service.check({ manual: true });
  updater.downloadUpdate = async () => {
    throw new Error('GET https://user:pass@api.github.com/repos/o/r?token=ghp_abcdefghijklmnop failed');
  };
  await assert.rejects(() => service.download(), (err) => {
    assert.equal(err.code, 'UPDATE_DOWNLOAD_FAILED');
    assert.equal(err.detail.includes('ghp_abcdefghijklmnop'), false);
    assert.equal(err.detail.includes('user:pass'), false);
    return true;
  });
  const state = service.state();
  const text = JSON.stringify(state);
  assert.equal(text.includes('ghp_abcdefghijklmnop'), false, '状态里不能带凭据');
  assert.equal(text.includes('user:pass'), false, '状态里不能带 URL 的 userinfo');
  assert.equal(text.includes('token='), false, '状态里不能带查询串');
  assert.match(state.download.message, /下载更新失败/);
});

test('更新器 error 事件里的文本同样脱敏', async () => {
  const { service, updater } = newService();
  await service.prepare();
  await service.check({ manual: true });
  await service.download();
  updater.emit('error', new Error('Cannot download https://api.github.com/x?access_token=gho_abcdefghijklmnop'));
  const state = service.state();
  assert.equal(state.download.state, 'failed');
  assert.match(state.download.message, /下载更新失败/);
  assert.equal(JSON.stringify(state).includes('gho_abcdefghijklmnop'), false);
});

test('下载时拿不到凭据：退回下载入口，不再重试更新器', async () => {
  const { service, updater } = newService();
  await service.prepare();
  await service.check({ manual: true });
  updater.downloadUpdate = async () => {
    const err = new Error('拿不到 gh 凭据，无法下载更新。');
    err.code = 'UPDATE_CREDENTIALS_UNAVAILABLE';
    throw err;
  };
  await assert.rejects(() => service.download(), (err) => err.code === 'UPDATE_DOWNLOAD_FAILED');
  const state = service.state();
  assert.equal(state.install.mode, 'download');
  assert.match(state.install.reason, /gh 凭据/);
  await assert.rejects(() => service.install({ confirmed: true }), (err) => err.code === 'UPDATE_INSTALL_UNAVAILABLE');
  assert.equal(updater.calls.quitAndInstall, 0);
});

test('安装必须由用户明确确认：没有确认就什么都不做', async () => {
  const { service, updater, created } = newService();
  await service.prepare();
  await service.check({ manual: true });
  await service.download();
  updater.emit('update-downloaded', {});

  await assert.rejects(() => service.install({}), (err) => err.code === 'CONFIRM_REQUIRED');
  await assert.rejects(() => service.install({ confirmed: false }), (err) => err.code === 'CONFIRM_REQUIRED');
  assert.equal(updater.calls.quitAndInstall, 0);
  assert.equal(created.beforeInstall, 0);

  const result = await service.install({ confirmed: true });
  assert.equal(result.ok, true);
  assert.equal(created.beforeInstall, 1, '安装前要先保存状态并结束终端');
  assert.equal(updater.calls.quitAndInstall, 1);
});

test('安装前会列出将被终止的运行中会话', async () => {
  const { service } = newService();
  const preview = service.installPreview();
  assert.equal(preview.ok, true);
  assert.equal(preview.running.length, 1);
  assert.equal(preview.running[0].id, 's1');
});

test('拿不到凭据时退回下载入口，并且不再重试创建更新器', async () => {
  let created = 0;
  const { service } = newService({
    createUpdater: async () => {
      created += 1;
      return null;
    },
  });
  await service.prepare();
  await service.check({ manual: true });
  await assert.rejects(() => service.download(), (err) => err.code === 'UPDATE_INSTALL_UNAVAILABLE');
  assert.equal(created, 1);
  assert.equal(service.state().install.mode, 'download');
  assert.match(service.state().install.reason, /gh 凭据|更新器不可用/);
  await assert.rejects(() => service.download(), (err) => err.code === 'UPDATE_INSTALL_UNAVAILABLE');
  assert.equal(created, 1);
});

test('状态里不会带上更新器的凭据', async () => {
  const secret = 'ghp_super_secret_token';
  const { service } = newService({
    createUpdater: async () => {
      const updater = fakeUpdater();
      updater.token = secret;
      return updater;
    },
  });
  await service.prepare();
  await service.check({ manual: true });
  await service.download();
  const text = JSON.stringify(service.state());
  assert.equal(text.includes(secret), false);
  assert.equal(text.includes('token'), false);
});

/* ---------------- 后台检查 ---------------- */

test('默认不做后台检查', () => {
  const scheduled = [];
  const timers = {
    setTimeout: (fn, ms) => {
      scheduled.push({ kind: 'timeout', fn, ms });
      return { unref() {} };
    },
    setInterval: (fn, ms) => {
      scheduled.push({ kind: 'interval', fn, ms });
      return { unref() {} };
    },
    clearTimeout() {},
    clearInterval() {},
  };
  const { service } = newService({ timers });
  service.start();
  assert.equal(scheduled.length, 0);
});

test('打开后台检查后启动检查一次，之后定期检查', async () => {
  const scheduled = [];
  const timers = {
    setTimeout: (fn, ms) => {
      scheduled.push({ kind: 'timeout', fn, ms });
      return { unref() {} };
    },
    setInterval: (fn, ms) => {
      scheduled.push({ kind: 'interval', fn, ms });
      return { unref() {} };
    },
    clearTimeout() {},
    clearInterval() {},
  };
  const { service } = newService({ background: true, timers, startupDelayMs: 1000, intervalMs: 60000 });
  service.start();
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[0].kind, 'timeout');
  assert.equal(scheduled[0].ms, 1000);
  assert.equal(scheduled[1].kind, 'interval');
  assert.equal(scheduled[1].ms, 60000);

  scheduled[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(service.state().status, 'available');
  assert.equal(service.state().manual, false);

  service.stop();
});
