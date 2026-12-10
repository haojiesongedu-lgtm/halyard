'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('../../src/main/store');
const { tempDir } = require('./helpers');

function newStore() {
  const dir = tempDir('halyard-store-');
  return { dir, file: path.join(dir, 'workbench.json'), store: new Store(path.join(dir, 'workbench.json')) };
}

test('没有文件时从空状态开始，不报错', () => {
  const { store } = newStore();
  store.load();
  assert.equal(store.loadWarning, '');
  assert.equal(store.data.project, null);
  assert.deepEqual(store.data.tasks, []);
});

test('保存后重新读取能恢复项目、工作区、任务、交接记录和会话', () => {
  const { file, store } = newStore();
  store.load();
  store.setProject({ mainRepo: '/tmp/repo', name: 'repo', path: '/tmp/repo' });
  store.setWorktrees([{ path: '/tmp/repo', branch: 'main' }, { path: '/tmp/wt', branch: 'feat' }]);
  store.selectWorktree('/tmp/wt');
  const task = store.addTask({ title: '修复登录', description: '说明', worktreePath: '/tmp/wt', status: 'doing' });
  const session = store.addSession({ worktreePath: '/tmp/wt', kind: 'shell', title: '终端' });
  store.addHandoff({ taskId: task.id, taskTitle: task.title, worktreePath: '/tmp/wt', agentId: 'claude', sessionId: session.id });
  store.save();

  const reloaded = new Store(file).load();
  assert.equal(reloaded.data.project.name, 'repo');
  assert.equal(reloaded.data.selectedWorktree, '/tmp/wt');
  assert.equal(reloaded.data.worktrees.length, 2);
  assert.equal(reloaded.data.tasks.length, 1);
  assert.equal(reloaded.data.tasks[0].title, '修复登录');
  assert.equal(reloaded.data.handoffs.length, 1);
  assert.equal(reloaded.data.sessions.length, 1);
  assert.equal(reloaded.data.sessions[0].state, 'running');
});

test('重启时把还在运行的会话标记为已退出', () => {
  const { file, store } = newStore();
  store.load();
  const running = store.addSession({ worktreePath: '/tmp/wt', kind: 'shell' });
  const exited = store.addSession({ worktreePath: '/tmp/wt', kind: 'shell' });
  store.updateSession(exited.id, { state: 'exited', exitCode: 0, exitReason: '退出码 0', exitedAt: 1 });
  store.save();

  const next = new Store(file).load();
  const marked = next.markRunningSessionsExited('应用已重启');
  assert.equal(marked, 1);
  assert.equal(next.findSession(running.id).state, 'exited');
  assert.match(next.findSession(running.id).exitReason, /重启/);
  assert.equal(next.findSession(exited.id).exitReason, '退出码 0');
});

test('记录文件损坏时备份并从空状态开始', () => {
  const { dir, file } = newStore();
  fs.writeFileSync(file, '{ not json');
  const store = new Store(file).load();
  assert.match(store.loadWarning, /损坏/);
  assert.equal(store.data.tasks.length, 0);
  const backups = fs.readdirSync(dir).filter((name) => name.includes('corrupt-'));
  assert.equal(backups.length, 1);
});

test('读取时丢弃结构不对的条目', () => {
  const { file, store } = newStore();
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      project: { name: 'x' },
      tasks: [{ id: 'a', title: '好任务' }, { nope: true }],
      sessions: [{ id: 's1', worktreePath: '/tmp' }, { id: 's2' }],
    })
  );
  store.load();
  assert.equal(store.data.project, null);
  assert.equal(store.data.tasks.length, 1);
  assert.equal(store.data.sessions.length, 1);
});

test('交接状态只保留应用能观测到的三种，旧的 submitted 归为已启动', () => {
  const { file } = newStore();
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      handoffs: [
        { id: 'h1', status: 'submitted' },
        { id: 'h2', status: 'whatever' },
        { id: 'h3', status: 'failed', error: '启动失败' },
      ],
    })
  );
  const loaded = new Store(file).load();
  assert.deepEqual(
    loaded.data.handoffs.map((item) => item.status),
    ['started', 'started', 'failed']
  );
  assert.equal(loaded.addHandoff({ status: 'submitted' }).status, 'started');
  assert.equal(loaded.addHandoff({ status: 'exited' }).status, 'exited');
});

test('重启后把会话已经不存在的「已启动」交接改成已退出', () => {
  const { store } = newStore();
  store.load();
  const session = store.addSession({ worktreePath: '/tmp/wt', kind: 'agent' });
  const running = store.addHandoff({ sessionId: session.id, status: 'started' });
  const orphan = store.addHandoff({ sessionId: 'session_不存在', status: 'started' });
  const noSession = store.addHandoff({ status: 'started' });

  assert.equal(store.reconcileHandoffs(), 2);
  const byId = (id) => store.data.handoffs.find((item) => item.id === id);
  assert.equal(byId(running.id).status, 'started');
  assert.equal(byId(orphan.id).status, 'exited');
  assert.equal(byId(noSession.id).status, 'exited');
  assert.ok(byId(orphan.id).endedAt > 0);

  store.updateSession(session.id, { state: 'exited', exitedAt: 42 });
  assert.equal(store.reconcileHandoffs(), 1);
  assert.equal(byId(running.id).status, 'exited');
  assert.equal(byId(running.id).endedAt, 42);
});

test('任务增删改', () => {
  const { store } = newStore();
  store.load();
  const task = store.addTask({ title: '  标题  ', description: 'd', worktreePath: '/tmp/wt', status: 'todo' });
  assert.equal(task.title, '标题');
  store.updateTask(task.id, { status: 'done', description: 'new' });
  assert.equal(store.findTask(task.id).status, 'done');
  assert.equal(store.findTask(task.id).description, 'new');
  assert.equal(store.removeTask(task.id), true);
  assert.equal(store.removeTask(task.id), false);
});
