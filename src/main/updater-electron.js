'use strict';

// 默认的更新器：只有门控通过（已正确签名、带 Developer ID 的 macOS 应用）时才会被创建。
// 私有仓库的凭据只来自用户已有的 gh 登录：
//   - 创建时只确认 gh 已登录（gh auth status），不读凭据；
//   - 每次下载开始时才读一次 token，交给 feed 配置；
//   - 下载结束（成功或失败）立刻把 feed 换成不带凭据的配置，并清掉仍然持有 provider 的引用
//     （electron-updater 6.8.11 的 clientPromise 和 updateInfoAndProvider）；
//   - 不写磁盘、不写日志（更新器日志整体静音）、不传给渲染进程（事件参数先脱敏）。
// 拿不到凭据时：创建阶段返回 null，下载阶段抛错，由上层退回 GitHub 下载入口。

const { execFile } = require('node:child_process');
const { findExecutable } = require('./agents');
const { redactValue } = require('./redact');

// 更新器默认把日志打到 console；这里整体静音，避免凭据或带凭据的地址出现在日志里。
const SILENT_LOGGER = { info() {}, warn() {}, error() {}, debug() {} };

function defaultRun(command, args, options) {
  return new Promise((resolve) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      resolve({
        code: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

function ghEnv() {
  return Object.assign({}, process.env, { GH_PROMPT_DISABLED: '1', NO_COLOR: '1' });
}

/** 确认本机 gh 已登录；只看退出码，不读凭据内容。 */
async function hasGhLogin(options) {
  const opts = options || {};
  const run = opts.run || defaultRun;
  const gh = findExecutable('gh', opts.pathEnv);
  if (!gh) return false;
  try {
    const result = await run(gh, ['auth', 'status'], {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      env: ghEnv(),
    });
    return Boolean(result && result.code === 0);
  } catch (err) {
    return false;
  }
}

/** 读取 gh 已登录的凭据；只返回给调用方，不写任何地方。 */
async function readGhToken(options) {
  const opts = options || {};
  const run = opts.run || defaultRun;
  const gh = findExecutable('gh', opts.pathEnv);
  if (!gh) return '';
  try {
    const result = await run(gh, ['auth', 'token'], {
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      env: ghEnv(),
    });
    if (!result || result.code !== 0) return '';
    return String(result.stdout || '').trim();
  } catch (err) {
    return '';
  }
}

function feedWithToken(repo, token) {
  return { provider: 'github', owner: repo.owner, repo: repo.repo, private: true, token };
}

// 清空用：不带 private。electron-updater 在 private 模式下会去读 GH_TOKEN / GITHUB_TOKEN，
// 那不是用户 gh 登录里的凭据，不能让它再进到更新器状态里。
function feedWithoutToken(repo) {
  return { provider: 'github', owner: repo.owner, repo: repo.repo };
}

/** setFeedURL 期间临时藏起环境变量里的 token，保证 provider 用的是我们刚从 gh 读到的那个。 */
function withEnvTokensHidden(fn) {
  const saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  try {
    return fn();
  } finally {
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

/** 把更新器状态里仍然持有带凭据 provider 的引用全部清掉；quitAndInstall 不依赖它们。 */
function clearCredentials(autoUpdater, repo) {
  try {
    autoUpdater.setFeedURL(feedWithoutToken(repo));
  } catch (err) {
    /* 换成不带凭据的配置失败时，下面的引用仍然要清 */
  }
  for (const key of ['updateInfoAndProvider', 'checkForUpdatesPromise', 'downloadPromise']) {
    try {
      autoUpdater[key] = null;
    } catch (err) {
      /* 只读属性忽略即可 */
    }
  }
}

/**
 * 创建 electron-updater 适配器；gh 没登录或更新器不可用时返回 null，由上层退回下载入口。
 * @param {{repo: {owner: string, repo: string}, pathEnv?: string, run?: Function, updater?: object}} options
 */
async function createElectronUpdater(options) {
  const opts = options || {};
  if (!opts.repo) return null;

  let autoUpdater = opts.updater || null;
  if (!autoUpdater) {
    try {
      ({ autoUpdater } = require('electron-updater'));
    } catch (err) {
      return null;
    }
  }
  if (!autoUpdater) return null;
  if (!(await hasGhLogin(opts))) return null;

  try {
    autoUpdater.logger = SILENT_LOGGER;
    autoUpdater.autoDownload = false;
    // 关掉退出时自动安装：安装和重启只能由用户明确确认。
    autoUpdater.autoInstallOnAppQuit = false;
    // 没有监听器时 EventEmitter 的 error 事件会直接抛，这里兜一个空监听。
    autoUpdater.on('error', () => {});
  } catch (err) {
    return null;
  }

  return {
    on(event, handler) {
      autoUpdater.on(event, (...args) => handler(...args.map((item) => redactValue(item))));
    },
    async downloadUpdate() {
      let token = await readGhToken(opts);
      if (!token) {
        const err = new Error('拿不到 gh 凭据，无法下载更新。');
        err.code = 'UPDATE_CREDENTIALS_UNAVAILABLE';
        throw err;
      }
      try {
        withEnvTokensHidden(() => autoUpdater.setFeedURL(feedWithToken(opts.repo, token)));
        const result = await autoUpdater.checkForUpdates();
        if (!result || result.isUpdateAvailable !== true) {
          throw new Error('更新器没有找到可安装的更新。');
        }
        return await autoUpdater.downloadUpdate();
      } finally {
        token = '';
        clearCredentials(autoUpdater, opts.repo);
      }
    },
    quitAndInstall() {
      autoUpdater.quitAndInstall();
    },
  };
}

module.exports = { createElectronUpdater, readGhToken, hasGhLogin, clearCredentials };
