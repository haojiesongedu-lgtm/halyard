'use strict';

const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { Store } = require('./store');
const { TerminalManager } = require('./pty');
const { WorkbenchService, errorPayload, fail } = require('./service');
const { defaultPathEnv } = require('./agents');
const { probeSignature } = require('./signature');
const { UpdateService } = require('./updates');
const { createGhTransport, createFixtureTransport } = require('./update-transport');
const { createElectronUpdater } = require('./updater-electron');
const { isSafeGithubUrl, pickDownloadUrl } = require('./update-url');

const APP_NAME = 'Halyard';
const APP_TITLE = 'Halyard · 本地开发工作台';
const UPDATE_REPO = { owner: 'haojiesongedu-lgtm', repo: 'halyard' };

app.setName(APP_NAME);

let mainWindow = null;
let service = null;
let updates = null;

function send(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const contents = mainWindow.webContents;
  if (!contents || contents.isDestroyed()) return;
  contents.send(channel, payload);
}

function snapshot() {
  const state = service.snapshot();
  state.update = updates ? updates.state() : null;
  return state;
}

function broadcastState() {
  send('halyard:state:changed', snapshot());
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 980,
    minHeight: 580,
    show: false,
    backgroundColor: '#14161a',
    title: APP_TITLE,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 15 },
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
}

async function openUpdateDownload(payload) {
  const latest = updates.state().latest;
  if (!latest) throw fail('UPDATE_NOT_AVAILABLE', '还没有可下载的版本。', '先检查更新。');
  const target = payload && payload.target === 'asset' ? 'asset' : 'release';
  const url = pickDownloadUrl(latest, target);
  if (!url) {
    throw fail('UPDATE_ASSET_MISSING', '这个版本没有可下载的安装包。', '请在 Release 页面上手动下载。');
  }
  if (!isSafeGithubUrl(url)) {
    throw fail('UPDATE_URL_INVALID', '下载地址不是 github.com 上的 https 链接，已取消打开。', url);
  }
  await shell.openExternal(url);
  return { ok: true, url };
}

async function dispatch(method, payload) {
  switch (method) {
    case 'state':
      return { ok: true, state: snapshot() };
    case 'project.choose': {
      const result = await dialog.showOpenDialog(mainWindow, {
        title: '选择 Git 仓库目录',
        buttonLabel: '打开',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (result.canceled || !result.filePaths.length) return { ok: true, canceled: true };
      return service.openProject(result.filePaths[0]);
    }
    case 'project.open':
      return service.openProject(payload.path);
    case 'project.close':
      return service.closeProject();
    case 'worktrees.refresh':
      return service.refreshWorktrees();
    case 'worktrees.previewPath':
      return service.previewWorktreePath(payload.branch);
    case 'worktrees.create':
      return service.createWorktree(payload);
    case 'worktrees.select':
      return service.selectWorktree(payload.path);
    case 'terminal.start':
      return service.startTerminal(payload);
    case 'terminal.write':
      return service.writeTerminal(payload.id, payload.data);
    case 'terminal.resize':
      return service.resizeTerminal(payload.id, payload.cols, payload.rows);
    case 'terminal.close':
      return service.closeTerminal(payload.id);
    case 'terminal.restart':
      return service.restartTerminal(payload.id);
    case 'task.create':
      return service.createTask(payload);
    case 'task.update':
      return service.updateTask(payload.id, payload.patch);
    case 'task.remove':
      return service.removeTask(payload.id);
    case 'task.openTerminal':
      return service.openTerminalForTask(payload.id);
    case 'agents.refresh':
      return service.refreshAgents();
    case 'handoff.preview':
      return service.previewHandoff(payload);
    case 'handoff.start':
      return service.startHandoff(payload);
    case 'update.check':
      return { ok: true, update: await updates.check({ manual: true }) };
    case 'update.open':
      return openUpdateDownload(payload);
    case 'update.download':
      return updates.download();
    case 'update.installPreview':
      return updates.installPreview();
    case 'update.install':
      return updates.install(payload);
    default:
      return { ok: false, error: { code: 'UNKNOWN_METHOD', message: `未知的操作：${method}`, detail: '' } };
  }
}

function registerIpc() {
  ipcMain.handle('halyard:invoke', async (event, request) => {
    const method = request && request.method;
    const payload = (request && request.payload) || {};
    try {
      const result = await dispatch(method, payload);
      if (result && typeof result === 'object' && 'ok' in result) return result;
      return { ok: true, result };
    } catch (err) {
      return { ok: false, error: errorPayload(err) };
    }
  });
}

function appBundlePath() {
  // .../Halyard.app/Contents/MacOS/Halyard → .../Halyard.app
  return path.resolve(process.execPath, '..', '..', '..');
}

function createUpdateTransport() {
  // 端到端测试用注入的模拟传输：不联网、不调用真实 gh。
  if (process.env.HALYARD_E2E === '1' && process.env.HALYARD_UPDATE_FIXTURE) {
    return createFixtureTransport({
      fixtureFile: process.env.HALYARD_UPDATE_FIXTURE,
      logFile: process.env.HALYARD_UPDATE_FIXTURE_LOG || '',
    });
  }
  return createGhTransport({ repo: UPDATE_REPO, pathEnv: defaultPathEnv() });
}

function bootstrap() {
  const store = new Store(path.join(app.getPath('userData'), 'workbench.json')).load();
  const terminals = new TerminalManager({ store });
  const version = app.getVersion();
  service = new WorkbenchService({
    store,
    terminals,
    appInfo: { name: APP_NAME, version, title: APP_TITLE, home: os.homedir() },
  });

  const packaged = app.isPackaged;
  updates = new UpdateService({
    currentVersion: version,
    repo: UPDATE_REPO,
    transport: createUpdateTransport(),
    packaged,
    // 从源码运行时默认不做后台联网检查；手动「检查更新」仍然可用。
    // HALYARD_UPDATE_CHECK=0 可以关掉打包产物的自动检查。
    background: packaged && process.env.HALYARD_UPDATE_CHECK !== '0',
    probeSignature: () => probeSignature({ appPath: appBundlePath(), packaged }),
    createUpdater: packaged ? (options) => createElectronUpdater(Object.assign({ pathEnv: defaultPathEnv() }, options)) : null,
    listRunningSessions: () => service.runningSessions(),
    beforeInstall: async () => {
      service.shutdown();
    },
  });

  service.on('changed', broadcastState);
  service.on('terminal-data', (payload) => send('halyard:pty:data', payload));
  service.on('terminal-exit', (payload) => send('halyard:pty:exit', payload));
  service.on('save-error', (err) => {
    store.loadWarning = `保存本地记录失败：${err && err.message ? err.message : err}`;
    broadcastState();
  });
  updates.on('changed', broadcastState);

  service.bootstrap();
  service.refreshAgents().catch(() => {});
  if (store.data.project) {
    service.refreshWorktrees().catch(() => {});
  }
  updates.prepare().catch(() => {});
  updates.start();
  registerIpc();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    bootstrap();
    createWindow();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    if (updates) updates.stop();
    if (service) service.shutdown();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
