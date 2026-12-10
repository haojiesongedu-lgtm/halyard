'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 假代理：打印就绪标记，把标准输入原样追加到 logPath；exitEarly 时打印完就退出。 */
function agentScript(logPath, options) {
  const opts = options || {};
  const lines = [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "fake-agent 1.0"; exit 0; fi',
    'echo FAKE-AGENT-READY',
    'stty -echo 2>/dev/null',
  ];
  if (opts.exitEarly) lines.push('exit 0');
  else lines.push(`cat >> '${logPath}'`);
  return `${lines.join('\n')}\n`;
}

function readIfExists(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return '';
  }
}

/** 记录应用往任何终端写入的次数。 */
function countWrites(terminals) {
  const counter = { count: 0 };
  const original = terminals.write.bind(terminals);
  terminals.write = (id, data) => {
    counter.count += 1;
    return original(id, data);
  };
  return counter;
}

test('确认启动后只启动代理：等 3 秒也不会写入任务文本或回车', async () => {
  const { service, terminals, output } = newService();
  const { main } = await openRepo(service);

  const bin = tempDir('halyard-bin-');
  const log = path.join(bin, 'stdin.log');
  const agentPath = makeExecutable(bin, 'claude', agentScript(log));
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

  const writes = countWrites(terminals);
  const res = service.startHandoff({ taskId: task.id, agentId: 'claude', confirmed: true });
  assert.equal(res.ok, true);
  const id = res.session.id;
  await waitFor(() => (output.get(id) || '').includes('FAKE-AGENT-READY'), 8000, '代理启动');
  await delay(3000);

  assert.equal(writes.count, 0, '应用不应该往终端写任何内容');
  assert.equal(readIfExists(log), '', '代理的标准输入应该一直是空的');
  assert.equal((output.get(id) || '').includes('修复登录跳转'), false, '终端里不应该出现任务文本');

  const record = service.store.data.handoffs[0];
  assert.equal(record.status, 'started');
  assert.equal(record.agentId, 'claude');
  assert.equal(record.sessionId, id);
  assert.equal(record.prompt, preview.prompt);
  assert.equal(service.store.findSession(id).state, 'running');
  assert.equal(service.store.findTask(task.id).status, 'doing');
  service.shutdown();
});

test('用户自己把任务文本粘贴进终端后，代理能收到', async () => {
  const { service, output } = newService();
  const { main } = await openRepo(service);

  const bin = tempDir('halyard-bin-');
  const log = path.join(bin, 'stdin.log');
  const agentPath = makeExecutable(bin, 'claude', agentScript(log));
  service.agents = [
    { id: 'claude', label: 'Claude Code', command: agentPath, path: agentPath, version: 'fake', usable: true },
  ];

  const task = service.createTask({
    title: '修复登录跳转',
    description: '点击登录后跳到空白页',
    worktreePath: main,
  }).task;

  const res = service.startHandoff({ taskId: task.id, agentId: 'claude', confirmed: true });
  const id = res.session.id;
  await waitFor(() => (output.get(id) || '').includes('FAKE-AGENT-READY'), 8000, '代理启动');

  const prompt = service.store.data.handoffs[0].prompt;
  service.writeTerminal(id, `${prompt}\r`);

  await waitFor(() => readIfExists(log).includes('任务：修复登录跳转'), 8000, '代理收到任务文本');
  const received = readIfExists(log);
  assert.match(received, /任务：修复登录跳转/);
  assert.match(received, /点击登录后跳到空白页/);
  assert.equal(service.store.data.handoffs[0].status, 'started');
  service.shutdown();
});

test('代理启动后提前退出：如实记为已退出，且没有任何写入', async () => {
  const { service, terminals } = newService();
  const { main } = await openRepo(service);

  const bin = tempDir('halyard-bin-');
  const log = path.join(bin, 'stdin.log');
  const agentPath = makeExecutable(bin, 'claude', agentScript(log, { exitEarly: true }));
  service.agents = [
    { id: 'claude', label: 'Claude Code', command: agentPath, path: agentPath, version: 'fake', usable: true },
  ];

  const task = service.createTask({ title: '修复登录跳转', worktreePath: main }).task;
  const writes = countWrites(terminals);
  const res = service.startHandoff({ taskId: task.id, agentId: 'claude', confirmed: true });
  assert.equal(res.ok, true);
  const id = res.session.id;

  await waitFor(() => service.store.findSession(id).state === 'exited', 8000, '代理退出');
  await waitFor(() => service.store.data.handoffs[0].status === 'exited', 8000, '交接记录变成已退出');

  const record = service.store.data.handoffs[0];
  assert.equal(record.status, 'exited');
  assert.ok(record.endedAt > 0);
  assert.equal(record.error, '');
  assert.equal(writes.count, 0, '应用不应该往终端写任何内容');
  assert.equal(readIfExists(log), '');
  assert.equal(terminals.isAlive(id), false);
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
