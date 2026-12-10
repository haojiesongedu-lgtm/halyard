'use strict';

// 默认的更新器：只有门控通过（已正确签名的 macOS 应用）时才会被创建。
// 私有仓库的凭据只来自用户已有的 gh 登录，只在内存里用一次：
// 不写磁盘、不写日志（更新器日志整体静音）、不传给渲染进程，函数返回后不再保留引用。

const { execFile } = require('node:child_process');
const { findExecutable } = require('./agents');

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
      env: Object.assign({}, process.env, { GH_PROMPT_DISABLED: '1', NO_COLOR: '1' }),
    });
    if (!result || result.code !== 0) return '';
    return String(result.stdout || '').trim();
  } catch (err) {
    return '';
  }
}

/**
 * 创建 electron-updater 适配器；拿不到凭据或更新器不可用时返回 null，由上层退回下载入口。
 * @param {{repo: {owner: string, repo: string}, pathEnv?: string, run?: Function}} options
 */
async function createElectronUpdater(options) {
  const opts = options || {};
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (err) {
    return null;
  }
  if (!autoUpdater || !opts.repo) return null;

  const token = await readGhToken(opts);
  if (!token) return null;

  try {
    autoUpdater.logger = SILENT_LOGGER;
    autoUpdater.autoDownload = false;
    // 关掉退出时自动安装：安装和重启只能由用户明确确认。
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.setFeedURL({
      provider: 'github',
      owner: opts.repo.owner,
      repo: opts.repo.repo,
      private: true,
      token,
    });
    // 没有监听器时 EventEmitter 的 error 事件会直接抛，这里兜一个空监听。
    autoUpdater.on('error', () => {});
  } catch (err) {
    return null;
  }

  return {
    on(event, handler) {
      autoUpdater.on(event, handler);
    },
    async downloadUpdate() {
      const result = await autoUpdater.checkForUpdates();
      if (!result || result.isUpdateAvailable !== true) {
        throw new Error('更新器没有找到可安装的更新。');
      }
      return autoUpdater.downloadUpdate();
    },
    quitAndInstall() {
      autoUpdater.quitAndInstall();
    },
  };
}

module.exports = { createElectronUpdater, readGhToken };
