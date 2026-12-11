'use strict';

// 默认的更新器：只有门控通过（已正确签名、带 Developer ID 的 macOS 应用）时才会被创建。
// 仓库是公开的，所以固定用匿名 feed：不调用 gh、不读任何 token、不带 private。
// 不写磁盘、不写日志（更新器日志整体静音）、不传给渲染进程（事件参数先脱敏）。

const { redactValue } = require('./redact');

// 更新器默认把日志打到 console；这里整体静音。
const SILENT_LOGGER = { info() {}, warn() {}, error() {}, debug() {} };

/** 公开仓库的 feed：只有 provider、owner、repo，没有 private，也没有 token。 */
function publicFeed(repo) {
  return { provider: 'github', owner: repo.owner, repo: repo.repo };
}

/**
 * 创建 electron-updater 适配器；没有仓库信息或更新器不可用时返回 null，由上层退回下载入口。
 * @param {{repo: {owner: string, repo: string}, updater?: object}} options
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

  try {
    autoUpdater.logger = SILENT_LOGGER;
    autoUpdater.autoDownload = false;
    // 关掉退出时自动安装：安装和重启只能由用户明确确认。
    autoUpdater.autoInstallOnAppQuit = false;
    // 没有监听器时 EventEmitter 的 error 事件会直接抛，这里兜一个空监听。
    autoUpdater.on('error', () => {});
    // 显式配置 feed，不依赖打包产物里的 app-update.yml。
    autoUpdater.setFeedURL(publicFeed(opts.repo));
  } catch (err) {
    return null;
  }

  return {
    on(event, handler) {
      autoUpdater.on(event, (...args) => handler(...args.map((item) => redactValue(item))));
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

module.exports = { createElectronUpdater };
