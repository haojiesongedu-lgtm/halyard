'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Store } = require('../../src/main/store');
const { TerminalManager } = require('../../src/main/pty');
const { WorkbenchService, buildPrompt } = require('../../src/main/service');
const { makeRepo, tempDir, makeExecutable } = require('./helpers');

function newService() {
  const dir = tempDir('halyard-svc-');
  const store = new Store(path.join(dir, 'workbench.json')).load();
  const terminals = new TerminalManager({ store });
  const service = new WorkbenchService({
    store,
    terminals,
    appInfo: { name: 'Halyard', version: '0.0.0-test', home: '' },
  });
  const output = new Map();
  service.on('terminal-data', ({ id, data }) => {
    output.set(id, (output.get(id) || '') + data);
  });
  return { service, store, terminals, dir, output };
}

/** 打开一个临时仓库，返回 git 认的主工作区路径。 */
async function openRepo(service) {
  const { repo, container } = makeRepo();
  await service.openProject(repo);
  return { repo, container, main: service.snapshot().worktrees[0].path };
}

function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + (timeoutMs || 8000);
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`等待超时：${label || ''}`));
      setTimeout(tick, 50);
    };
    tick();
  });
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return false;
  }
}

test('打开非仓库目录时返回明确的错误并写进状态', async () => {
  const { service } = newService();
  const plain = tempDir('halyard-plain-');
  const res = await service.openProject(plain);
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'NOT_A_REPO');
  assert.match(res.error.message, /不是 Git 仓库/);
  assert.equal(service.snapshot().project, null);
  assert.equal(service.snapshot().projectError.code, 'NOT_A_REPO');
});

test('打开仓库、创建工作区并选中它', async () => {
  const { service } = newService();
  const { main } = await openRepo(service);
  assert.equal(service.snapshot().worktrees.length, 1);

  const created = await service.createWorktree({ branch: 'feat/login' });
  assert.equal(created.ok, true);
  const snapshot = service.snapshot();
  assert.equal(snapshot.worktrees.length, 2);
  assert.equal(snapshot.selectedWorktree, created.worktree.path);
  assert.equal(service.store.data.worktrees.length, 2);
  assert.notEqual(created.worktree.path, main);

  await assert.rejects(() => service.createWorktree({ branch: 'feat/login' }), (err) => {
    assert.equal(err.code, 'BRANCH_EXISTS');
    return true;
  });
});

test('终端是真实 PTY：工作目录正确、能收发、尺寸可变', async () => {
  const { service, terminals, output } = newService();
  await openRepo(service);
  const created = await service.createWorktree({ branch: 'feat/term' });

  const res = service.startTerminal({ worktreePath: created.worktree.path });
  assert.equal(res.ok, true);
  const id = res.session.id;

  service.writeTerminal(id, 'pwd\r');
  await waitFor(() => (output.get(id) || '').includes(created.worktree.path), 8000, 'pwd 输出');

  service.resizeTerminal(id, 100, 30);
  service.writeTerminal(id, 'stty size\r');
  await waitFor(() => /30 100/.test(output.get(id) || ''), 8000, 'stty size');

  assert.equal(terminals.isAlive(id), true);
  service.shutdown();
});

test('关闭终端后进程和后台任务都不残留', async () => {
  const { service, terminals, output } = newService();
  const { main } = await openRepo(service);

  const res = service.startTerminal({ worktreePath: main });
  const id = res.session.id;
  const shellPid = terminals.pidOf(id);

  service.writeTerminal(id, 'sleep 300 & echo BG=$!\r');
  await waitFor(() => /BG=\d+/.test(output.get(id) || ''), 8000, '后台任务 pid');
  const backgroundPid = Number((output.get(id) || '').match(/BG=(\d+)/)[1]);
  assert.equal(alive(shellPid), true);
  assert.equal(alive(backgroundPid), true);

  service.closeTerminal(id);
  await waitFor(() => !alive(shellPid), 8000, 'shell 退出');
  await waitFor(() => !alive(backgroundPid), 8000, '后台任务退出');
  assert.equal(terminals.isAlive(id), false);
  assert.equal(service.store.findSession(id), null);
  service.shutdown();
});

test('从任务打开对应工作区的终端', async () => {
  const { service } = newService();
  const { main } = await openRepo(service);
  const task = service.createTask({ title: '修复跳转', worktreePath: main }).task;

  const first = service.openTerminalForTask(task.id);
  assert.equal(first.ok, true);
  assert.equal(first.started, true);
  assert.equal(first.session.worktreePath, main);

  const second = service.openTerminalForTask(task.id);
  assert.equal(second.started, false);
  assert.equal(second.session.id, first.session.id);
  service.shutdown();
});

test('交接必须先确认；确认后启动代理并提交任务文本', async () => {
  const { service, output } = newService();
  const { main } = await openRepo(service);

  const bin = tempDir('halyard-bin-');
  const agentPath = makeExecutable(bin, 'claude', '#!/bin/sh\necho FAKE-AGENT-READY\ncat\n');
  service.agents = [
    { id: 'claude', label: 'Claude Code', command: agentPath, path: agentPath, version: 'fake', usable: true },
  ];

  const task = service.createTask({
    title: '修复登录跳转',
    description: '点击登录后跳到空白页',
    worktreePath: main,
  }).task;

  assert.throws(() => service.startHandoff({ taskId: task.id, agentId: 'claude' }), (err) => {
    assert.equal(err.code, 'CONFIRM_REQUIRED');
    return true;
  });
  assert.equal(service.store.data.handoffs.length, 0);

  const preview = service.previewHandoff({ taskId: task.id, agentId: 'claude' });
  assert.match(preview.prompt, /任务：修复登录跳转/);
  assert.match(preview.prompt, /点击登录后跳到空白页/);
  assert.equal(
    preview.prompt,
    buildPrompt(service.store.findTask(task.id), { path: preview.worktree.path, branch: preview.worktree.branch })
  );

  const res = service.startHandoff({ taskId: task.id, agentId: 'claude', confirmed: true });
  assert.equal(res.ok, true);
  const id = res.session.id;
  await waitFor(() => (output.get(id) || '').includes('FAKE-AGENT-READY'), 8000, '代理启动');
  await waitFor(() => (output.get(id) || '').includes('任务：修复登录跳转'), 8000, '任务文本写入');

  const record = service.store.data.handoffs[0];
  assert.equal(record.status, 'submitted');
  assert.equal(record.agentId, 'claude');
  assert.equal(service.store.findTask(task.id).status, 'doing');
  service.shutdown();
});

test('本机没有可用代理时交接失败并给出提示，终端仍然可用', async () => {
  const { service, output } = newService();
  const { main } = await openRepo(service);
  service.agents = [
    { id: 'claude', label: 'Claude Code', command: 'claude', path: '', version: '', usable: false },
  ];

  const task = service.createTask({ title: '任务', worktreePath: main }).task;
  assert.throws(() => service.startHandoff({ taskId: task.id, agentId: 'claude', confirmed: true }), (err) => {
    assert.equal(err.code, 'AGENT_UNAVAILABLE');
    assert.match(err.message, /没有检测到/);
    return true;
  });

  const term = service.startTerminal({ worktreePath: main });
  service.writeTerminal(term.session.id, 'echo STILL-WORKS\r');
  await waitFor(() => (output.get(term.session.id) || '').includes('STILL-WORKS'), 8000, '终端可用');
  service.shutdown();
});

test('重启恢复：上次开着的终端显示为已退出，任务和项目还在', async () => {
  const first = newService();
  const { main } = await openRepo(first.service);
  first.service.createTask({ title: '持久任务', worktreePath: main });
  const session = first.service.startTerminal({ worktreePath: main });
  const shellPid = first.terminals.pidOf(session.session.id);
  const file = first.store.file;

  first.terminals.dispose();
  await waitFor(() => !alive(shellPid), 8000, '退出');
  first.store.save();

  const next = new Store(file).load();
  const marked = next.markRunningSessionsExited('应用已重启');
  assert.equal(marked, 1);
  assert.equal(next.findSession(session.session.id).state, 'exited');
  assert.equal(next.data.tasks.length, 1);
  assert.equal(next.data.project.name, 'repo');
});
