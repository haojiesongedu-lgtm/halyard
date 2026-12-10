'use strict';

// 更新服务：负责检查、状态、安装路径门控和下载/安装的确认。
// 传输层、签名探测和更新器都通过注入进来，所以整套流程可以在不联网、不签名的情况下测试。
//
// 门控规则（安全要求）：
//   只有当前运行的是通过 codesign 校验、不是 ad-hoc、带团队标识、并且用 Developer ID 签名的
//   macOS 应用时，才允许创建并使用 Electron 受信任的更新器去下载和安装。
//   其它任何情况都只提供 GitHub 下载入口，绝不下载、绝不替换应用、绝不调用安装或重启。

const { EventEmitter } = require('node:events');
const { isNewerVersion } = require('./version');
const { pickLatestRelease } = require('./update-transport');
const { redactSecrets } = require('./redact');

const DEFAULT_STARTUP_DELAY_MS = 10000;
const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;

// 门控原因：给界面用的简短中文说明；探测的原始输出放在 detail 里。
const GATE_REASON = {
  'not-packaged': '当前是从源码运行，不会自动下载或安装更新。',
  'not-darwin': '只有 macOS 应用才会自动安装更新。',
  'no-app-path': '拿不到应用包路径，无法确认签名。',
  'verify-failed': '应用没有通过签名校验。',
  'ad-hoc': '应用是 ad-hoc 签名。',
  'no-team': '签名里没有团队标识。',
  'no-developer-id': '应用不是用 Developer ID 签名的。',
  'probe-failed': '无法确认应用签名。',
};

function fail(code, message, detail) {
  const err = new Error(message);
  err.code = code;
  err.detail = detail || '';
  return err;
}

function errorPayload(err) {
  return {
    code: (err && err.code) || 'UNKNOWN',
    message: (err && err.message) || '未知错误',
    detail: (err && err.detail) || '',
  };
}

const STATUS_TEXT = {
  idle: '还没有检查更新。',
  checking: '正在检查更新…',
  'no-release': '仓库里还没有发布过正式版本。',
};

class UpdateService extends EventEmitter {
  constructor(options) {
    super();
    const opts = options || {};
    this.currentVersion = opts.currentVersion || '0.0.0';
    this.repo = opts.repo;
    this.transport = opts.transport;
    this.probeSignature = opts.probeSignature || (async () => ({ signed: false, reason: 'no-probe', detail: '' }));
    this.createUpdater = opts.createUpdater || null;
    this.packaged = opts.packaged !== false;
    this.background = opts.background === true;
    this.startupDelayMs = opts.startupDelayMs === undefined ? DEFAULT_STARTUP_DELAY_MS : opts.startupDelayMs;
    this.intervalMs = opts.intervalMs === undefined ? DEFAULT_INTERVAL_MS : opts.intervalMs;
    this.timers = opts.timers || { setTimeout, setInterval, clearTimeout, clearInterval };
    this.now = opts.now || (() => Date.now());
    this.listRunningSessions = opts.listRunningSessions || (() => []);
    this.beforeInstall = opts.beforeInstall || (async () => {});

    this._status = 'idle';
    this._manual = false;
    this._checkedAt = 0;
    this._latest = null;
    this._latestSeen = '';
    this._message = STATUS_TEXT.idle;
    this._detail = '';
    this._gate = null;
    this._gatePromise = null;
    this._updater = null;
    this._updaterFailed = false;
    this._download = { state: 'idle', percent: 0, message: '' };
    this._startupTimer = null;
    this._intervalTimer = null;
  }

  _changed() {
    this.emit('changed');
  }

  state() {
    return {
      repo: this.repo ? `${this.repo.owner}/${this.repo.repo}` : '',
      currentVersion: this.currentVersion,
      source: this.transport ? this.transport.kind : 'none',
      background: this.background,
      status: this._status,
      manual: this._manual,
      checkedAt: this._checkedAt,
      message: this._message,
      detail: this._detail,
      latest: this._latest ? Object.assign({}, this._latest) : null,
      install: this._gate || { mode: 'pending', reason: '正在确认应用签名…', detail: '' },
      download: Object.assign({}, this._download),
    };
  }

  /** 启动时调用：确认安装门控，并按配置安排后台检查。 */
  async prepare() {
    await this.installGate();
    this._changed();
    return this.state();
  }

  start() {
    if (!this.background) return;
    if (this.startupDelayMs >= 0 && !this._startupTimer) {
      this._startupTimer = this.timers.setTimeout(() => {
        this._startupTimer = null;
        this.check({ manual: false }).catch(() => {});
      }, this.startupDelayMs);
      if (this._startupTimer && typeof this._startupTimer.unref === 'function') this._startupTimer.unref();
    }
    if (this.intervalMs > 0 && !this._intervalTimer) {
      this._intervalTimer = this.timers.setInterval(() => {
        this.check({ manual: false }).catch(() => {});
      }, this.intervalMs);
      if (this._intervalTimer && typeof this._intervalTimer.unref === 'function') this._intervalTimer.unref();
    }
  }

  stop() {
    if (this._startupTimer) this.timers.clearTimeout(this._startupTimer);
    if (this._intervalTimer) this.timers.clearInterval(this._intervalTimer);
    this._startupTimer = null;
    this._intervalTimer = null;
  }

  /** 门控只算一次并缓存：未签名、签名校验不通过、源码运行、更新器不可用，一律退回下载入口。 */
  installGate() {
    if (!this._gatePromise) {
      this._gatePromise = this._computeGate().then((gate) => {
        this._gate = gate;
      });
    }
    // 探测只做一次，但结果以当前值为准：下载时凭据失效会把门控降级成下载入口。
    return this._gatePromise.then(() => this._gate);
  }

  async _computeGate() {
    if (!this.packaged) {
      return { mode: 'download', reason: GATE_REASON['not-packaged'], detail: '' };
    }
    let probe;
    try {
      probe = await this.probeSignature();
    } catch (err) {
      probe = { signed: false, reason: 'probe-failed', detail: err && err.message ? err.message : String(err) };
    }
    // 双重保险：探测说「已签名」还不够，必须同时确认签名链里有 Developer ID Application。
    if (!probe || probe.signed !== true || probe.developerId !== true) {
      let key = probe && GATE_REASON[probe.reason] ? probe.reason : 'verify-failed';
      if (probe && probe.signed === true && probe.developerId !== true) key = 'no-developer-id';
      return {
        mode: 'download',
        reason: GATE_REASON[key],
        detail: (probe && probe.detail) || '',
      };
    }
    if (typeof this.createUpdater !== 'function') {
      return { mode: 'download', reason: '更新器不可用。', detail: '' };
    }
    return { mode: 'updater', reason: '', detail: '' };
  }

  /** 手动或后台检查一次。 */
  async check(input) {
    const manual = Boolean(input && input.manual);
    if (this._status === 'checking') return this.state();
    this._status = 'checking';
    this._manual = manual;
    this._message = STATUS_TEXT.checking;
    this._detail = '';
    this._changed();

    // 门控只算一次：检查结果里必须带着明确的安装路径。
    await this.installGate();

    let result;
    try {
      result = await this.transport.fetchReleases();
    } catch (err) {
      result = { ok: false, status: 'failed', message: '检查更新失败。', detail: err && err.message ? err.message : String(err) };
    }

    this._checkedAt = this.now();
    const latest = result && result.ok === true ? pickLatestRelease(result.releases) : null;
    if (!result || result.ok !== true) {
      const status = (result && result.status) || 'failed';
      this._status = status;
      this._latest = null;
      this._message = (result && result.message) || '检查更新失败。';
      this._detail = (result && result.detail) || '';
    } else if (!latest) {
      this._status = 'no-release';
      this._latest = null;
      this._message = STATUS_TEXT['no-release'];
      this._detail = Array.isArray(result.releases) && result.releases.length
        ? '已发布的版本都是草稿、预发布或标签不是版本号。'
        : '';
    } else if (isNewerVersion(latest.version, this.currentVersion)) {
      this._status = 'available';
      this._latest = latest;
      this._message = `发现新版本 ${latest.version}`;
      this._detail = '';
    } else {
      this._status = 'up-to-date';
      this._latest = latest;
      this._message = `已是最新版本（最新发布 ${latest.version}）`;
      this._detail = '';
    }

    const seen = this._latest ? this._latest.version : '';
    if (seen !== this._latestSeen) {
      this._download = { state: 'idle', percent: 0, message: '' };
      this._latestSeen = seen;
    }
    this._changed();
    return this.state();
  }

  async _ensureUpdater() {
    if (this._updater || this._updaterFailed) return this._updater;
    let updater = null;
    try {
      updater = await this.createUpdater({ repo: this.repo, currentVersion: this.currentVersion });
    } catch (err) {
      updater = null;
    }
    if (!updater) {
      this._updaterFailed = true;
      this._gate = { mode: 'download', reason: '拿不到 gh 凭据或更新器不可用，已改为手动下载。', detail: '' };
      this._changed();
      return null;
    }
    if (typeof updater.on === 'function') {
      updater.on('download-progress', (info) => {
        const percent = info && typeof info.percent === 'number' ? Math.max(0, Math.min(100, Math.round(info.percent))) : 0;
        this._download = { state: 'downloading', percent, message: `正在下载更新… ${percent}%` };
        this._changed();
      });
      updater.on('update-downloaded', () => {
        this._download = { state: 'downloaded', percent: 100, message: '更新已下载，确认后才会安装并重启。' };
        this._changed();
      });
      updater.on('error', (err) => {
        this._download = {
          state: 'failed',
          percent: 0,
          message: `下载更新失败：${redactSecrets(err && err.message ? err.message : '未知错误')}`,
        };
        this._changed();
      });
    }
    this._updater = updater;
    return updater;
  }

  /** 用户点「下载更新」才会走到这里。未通过门控时直接拒绝，不下载、不替换、不重启。 */
  async download() {
    const gate = await this.installGate();
    if (gate.mode !== 'updater') {
      throw fail('UPDATE_INSTALL_UNAVAILABLE', '当前不能自动下载和安装更新。', `${gate.reason}请改用 GitHub 下载入口。`);
    }
    const updater = await this._ensureUpdater();
    if (!updater) {
      throw fail(
        'UPDATE_INSTALL_UNAVAILABLE',
        '当前不能自动下载和安装更新。',
        `${this._gate ? this._gate.reason : ''}请改用 GitHub 下载入口。`
      );
    }
    this._download = { state: 'downloading', percent: 0, message: '正在下载更新…' };
    this._changed();
    try {
      await updater.downloadUpdate();
    } catch (err) {
      if (err && err.code === 'UPDATE_CREDENTIALS_UNAVAILABLE') {
        // 凭据没了：退回 GitHub 下载入口，不再重试更新器。
        this._updater = null;
        this._updaterFailed = true;
        this._gate = { mode: 'download', reason: '拿不到 gh 凭据，已改为手动下载。', detail: '' };
      }
      const message = redactSecrets(err && err.message ? err.message : '未知错误');
      this._download = {
        state: 'failed',
        percent: 0,
        message: `下载更新失败：${message}`,
      };
      this._changed();
      throw fail('UPDATE_DOWNLOAD_FAILED', '下载更新失败。', message);
    }
    return { ok: true, download: Object.assign({}, this._download) };
  }

  /** 安装前给界面用：列出确认后会被终止的运行中终端。 */
  installPreview() {
    return { ok: true, running: this.listRunningSessions() };
  }

  /** 安装并重启：必须由用户明确确认，并且仍然要通过门控。 */
  async install(input) {
    const payload = input || {};
    if (payload.confirmed !== true) {
      throw fail('CONFIRM_REQUIRED', '需要先确认，安装和重启不会自动发生。');
    }
    const gate = await this.installGate();
    if (gate.mode !== 'updater' || !this._updater) {
      throw fail(
        'UPDATE_INSTALL_UNAVAILABLE',
        '当前不能自动安装更新。',
        `${gate.reason || '更新器不可用。'}请改用 GitHub 下载入口。`
      );
    }
    if (this._download.state !== 'downloaded') {
      throw fail('UPDATE_NOT_DOWNLOADED', '更新还没有下载完成。', '先下载更新，下载完成后再确认安装。');
    }
    await this.beforeInstall();
    this._updater.quitAndInstall();
    return { ok: true };
  }
}

module.exports = { UpdateService, errorPayload, DEFAULT_STARTUP_DELAY_MS, DEFAULT_INTERVAL_MS };
