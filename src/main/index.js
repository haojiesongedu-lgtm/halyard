'use strict';

const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const { Store } = require('./store');
const { TerminalManager } = require('./pty');
const { WorkbenchService, errorPayload } = require('./service');

const APP_NAME = 'Halyard';
const APP_TITLE = 'Halyard · 本地开发工作台';

app.setName(APP_NAME);

let mainWindow = null;
let service = null;

function send(channel, payload) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const contents = mainWindow.webContents;
  if (!contents || contents.isDestroyed()) return;
  contents.send(channel, payload);
}

function broadcastState() {
  send('halyard:state:changed', service.snapshot());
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

async function dispatch(method, payload) {
  switch (method) {
    case 'state':
      return { ok: true, state: service.snapshot() };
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

function bootstrap() {
  const store = new Store(path.join(app.getPath('userData'), 'workbench.json')).load();
  const terminals = new TerminalManager({ store });
  service = new WorkbenchService({
    store,
    terminals,
    appInfo: { name: APP_NAME, version: app.getVersion(), title: APP_TITLE, home: os.homedir() },
  });

  service.on('changed', broadcastState);
  service.on('terminal-data', (payload) => send('halyard:pty:data', payload));
  service.on('terminal-exit', (payload) => send('halyard:pty:exit', payload));
  service.on('save-error', (err) => {
    store.loadWarning = `保存本地记录失败：${err && err.message ? err.message : err}`;
    broadcastState();
  });

  service.bootstrap();
  service.refreshAgents().catch(() => {});
  if (store.data.project) {
    service.refreshWorktrees().catch(() => {});
  }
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
    if (service) service.shutdown();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
