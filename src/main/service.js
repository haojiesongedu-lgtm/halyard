'use strict';

// 工作台服务层：把 Store、git、终端、代理探测组合成界面能直接调用的动作。
// 这里不引用 electron，方便在普通 Node 里做单元测试。

const { EventEmitter } = require('node:events');
const path = require('node:path');
const fs = require('node:fs');
const git = require('./git');
const { detectAgents, agentById } = require('./agents');

const PROMPT_WRITE_DELAY = 1500;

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

/** 交给代理的任务文本。 */
function buildPrompt(task, worktree) {
  const lines = [`任务：${task.title}`];
  if (task.description && task.description.trim()) {
    lines.push('', '说明：', task.description.trim());
  }
  lines.push('', `目标工作区：${worktree.path}`);
  if (worktree.branch) lines.push(`分支：${worktree.branch}`);
  lines.push('', '请在当前工作区内完成这个任务，完成后简要说明改动。');
  return lines.join('\n');
}

class WorkbenchService extends EventEmitter {
  constructor(options) {
    super();
    this.store = options.store;
    this.terminals = options.terminals;
    this.appInfo = options.appInfo || { name: 'Halyard', version: '0.0.0' };
    this.worktrees = [];
    this.worktreesLoading = false;
    this.worktreesError = null;
    this.projectError = null;
    this.agents = [];
    this.agentsCheckedAt = 0;
    this.busy = { creatingWorktree: false };
    this.handoffTimers = new Map();

    this.terminals.on('data', (id, data) => this.emit('terminal-data', { id, data }));
    this.terminals.on('exit', (id, info) => this._onTerminalExit(id, info));
  }

  /** 应用启动时调用：把上次还开着的会话标记为已退出。 */
  bootstrap() {
    const marked = this.store.markRunningSessionsExited('应用已重启，会话随进程退出');
    if (marked > 0) this.store.save();
    return marked;
  }

  snapshot() {
    const data = this.store.data;
    return {
      app: this.appInfo,
      project: data.project,
      projectError: this.projectError,
      worktrees: this.worktrees,
      worktreesLoading: this.worktreesLoading,
      worktreesError: this.worktreesError,
      selectedWorktree: data.selectedWorktree,
      sessions: data.sessions,
      tasks: data.tasks,
      handoffs: data.handoffs,
      agents: this.agents,
      agentsCheckedAt: this.agentsCheckedAt,
      storeWarning: this.store.loadWarning,
      busy: this.busy,
    };
  }

  _changed(persist) {
    if (persist !== false) {
      try {
        this.store.save();
      } catch (err) {
        this.emit('save-error', err);
      }
    }
    this.emit('changed');
  }

  _requireProject() {
    const project = this.store.data.project;
    if (!project) throw fail('PROJECT_REQUIRED', '还没有打开仓库。', '先在左侧选择一个 Git 仓库。');
    return project;
  }

  _findWorktree(worktreePath) {
    return this.worktrees.find((wt) => wt.path === worktreePath) || null;
  }

  _requireUsableWorktree(worktreePath) {
    const target = String(worktreePath || '').trim();
    if (!target) throw fail('WORKTREE_REQUIRED', '请先选择一个工作区。');
    const wt = this._findWorktree(target);
    if (!wt) throw fail('WORKTREE_NOT_FOUND', `找不到工作区：${target}`, '它可能已经被删除，刷新工作区列表后重试。');
    if (wt.missing) throw fail('WORKTREE_MISSING', `工作区目录已丢失：${target}`, '请先在终端里恢复或清理这个 worktree。');
    if (wt.bare) throw fail('WORKTREE_BARE', '裸仓库没有工作目录，无法启动终端。');
    return wt;
  }

  async openProject(dirPath) {
    const info = await git.inspectDirectory(dirPath);
    if (!info.ok) {
      this.projectError = {
        code: info.code,
        message: info.message,
        hint: info.hint || '',
        detail: info.detail || '',
        path: info.path || String(dirPath || ''),
        at: Date.now(),
      };
      this._changed(false);
      return { ok: false, error: this.projectError };
    }

    this._closeAllSessions();
    this.projectError = null;
    this.store.setProject({
      mainRepo: info.mainRepo,
      name: info.mainRepoName,
      path: info.path,
    });
    this.worktrees = [];
    this._changed();
    await this.refreshWorktrees();
    await this.refreshAgents();
    return { ok: true, project: this.store.data.project, worktrees: this.worktrees };
  }

  closeProject() {
    this._closeAllSessions();
    this.store.clearProject();
    this.worktrees = [];
    this.worktreesError = null;
    this.projectError = null;
    this._changed();
    return { ok: true };
  }

  _closeAllSessions() {
    this.terminals.dispose();
    for (const item of this.handoffTimers.values()) clearTimeout(item.timer);
    this.handoffTimers.clear();
    this.store.data.sessions = [];
  }

  async refreshWorktrees() {
    const project = this.store.data.project;
    if (!project) {
      this.worktrees = [];
      this._changed(false);
      return { ok: true, worktrees: [] };
    }
    this.worktreesLoading = true;
    this._changed(false);
    try {
      const list = await git.listWorktrees(project.mainRepo);
      this.worktrees = list;
      this.worktreesError = null;
      this.store.setWorktrees(list.map((wt) => ({ path: wt.path, branch: wt.branch })));
      this._pruneOrphanSessions();
      this._changed();
      return { ok: true, worktrees: list };
    } catch (err) {
      this.worktreesError = errorPayload(err);
      this._changed(false);
      return { ok: false, error: this.worktreesError };
    } finally {
      this.worktreesLoading = false;
      this.emit('changed');
    }
  }

  _pruneOrphanSessions() {
    const known = new Set(this.worktrees.map((wt) => wt.path));
    const before = this.store.data.sessions.length;
    this.store.data.sessions = this.store.data.sessions.filter(
      (session) => known.has(session.worktreePath) || this.terminals.isAlive(session.id)
    );
    if (this.store.data.sessions.length !== before) this._changed();
  }

  async createWorktree(input) {
    const project = this._requireProject();
    if (this.busy.creatingWorktree) {
      throw fail('BUSY', '正在创建工作区，请稍候。');
    }
    this.busy.creatingWorktree = true;
    this.emit('changed');
    try {
      const created = await git.createWorktree(project.mainRepo, input || {});
      await this.refreshWorktrees();
      this.store.selectWorktree(created.path);
      this._changed();
      return { ok: true, worktree: created };
    } finally {
      this.busy.creatingWorktree = false;
      this.emit('changed');
    }
  }

  previewWorktreePath(branch) {
    const project = this._requireProject();
    return { ok: true, path: git.defaultWorktreePath(project.mainRepo, String(branch || '').trim() || 'new-branch') };
  }

  selectWorktree(worktreePath) {
    const wt = this._requireUsableWorktree(worktreePath);
    this.store.selectWorktree(wt.path);
    this._changed();
    return { ok: true, worktree: wt };
  }

  startTerminal(input) {
    const wt = this._requireUsableWorktree(input && input.worktreePath);
    const record = this.terminals.start({
      worktreePath: wt.path,
      cols: input.cols,
      rows: input.rows,
      kind: 'shell',
      title: '终端',
    });
    this._changed();
    return { ok: true, session: record };
  }

  restartTerminal(id) {
    const record = this.store.findSession(id);
    if (!record) throw fail('SESSION_NOT_FOUND', '找不到这个终端会话。');
    if (record.kind === 'agent') {
      throw fail('AGENT_RESTART_MANUAL', '代理会话不能直接重启。', '请从任务里重新发起「交接给代理」。');
    }
    if (this.terminals.isAlive(id)) throw fail('SESSION_RUNNING', '这个终端还在运行。');
    const wt = this._requireUsableWorktree(record.worktreePath);
    this.store.removeSession(id);
    const next = this.terminals.start({
      worktreePath: wt.path,
      cols: 80,
      rows: 24,
      kind: 'shell',
      title: '终端',
    });
    this._changed();
    return { ok: true, session: next, replaced: id };
  }

  writeTerminal(id, data) {
    if (!this.terminals.isAlive(id)) return { ok: false, error: errorPayload(fail('SESSION_EXITED', '终端已经退出。')) };
    this.terminals.write(id, data);
    return { ok: true };
  }

  resizeTerminal(id, cols, rows) {
    const ok = this.terminals.resize(id, cols, rows);
    return { ok };
  }

  /** 关闭终端：杀掉进程并移除会话记录。已经退出的会话同样从这里移除。 */
  closeTerminal(id) {
    const record = this.store.findSession(id);
    if (!record) throw fail('SESSION_NOT_FOUND', '找不到这个终端会话。');
    if (this.terminals.isAlive(id)) this.terminals.close(id);
    this.store.removeSession(id);
    this._changed();
    return { ok: true };
  }

  createTask(input) {
    const payload = input || {};
    const title = String(payload.title || '').trim();
    if (!title) throw fail('TASK_TITLE_REQUIRED', '请填写任务标题。');
    const worktreePath = String(payload.worktreePath || '').trim();
    if (worktreePath && !this._findWorktree(worktreePath)) {
      throw fail('WORKTREE_NOT_FOUND', `任务指向的工作区不存在：${worktreePath}`);
    }
    const task = this.store.addTask({
      title,
      description: payload.description,
      worktreePath,
      status: payload.status,
    });
    this._changed();
    return { ok: true, task };
  }

  updateTask(id, patch) {
    const existing = this.store.findTask(id);
    if (!existing) throw fail('TASK_NOT_FOUND', '找不到这个任务。');
    if (patch && typeof patch.title === 'string' && !patch.title.trim()) {
      throw fail('TASK_TITLE_REQUIRED', '任务标题不能为空。');
    }
    const task = this.store.updateTask(id, patch || {});
    this._changed();
    return { ok: true, task };
  }

  removeTask(id) {
    const removed = this.store.removeTask(id);
    if (!removed) throw fail('TASK_NOT_FOUND', '找不到这个任务。');
    this._changed();
    return { ok: true };
  }

  /** 从任务打开对应工作区的终端：已有运行中的会话就复用，否则新建一个。 */
  openTerminalForTask(taskId) {
    const task = this.store.findTask(taskId);
    if (!task) throw fail('TASK_NOT_FOUND', '找不到这个任务。');
    if (!task.worktreePath) throw fail('TASK_NO_WORKTREE', '这个任务还没有指定目标工作区。', '在任务详情里选择一个工作区。');
    const wt = this._requireUsableWorktree(task.worktreePath);
    this.store.selectWorktree(wt.path);
    const running = this.store
      .sessionsForWorktree(wt.path)
      .find((session) => session.kind === 'shell' && this.terminals.isAlive(session.id));
    if (running) {
      this._changed();
      return { ok: true, session: running, started: false, worktreePath: wt.path };
    }
    const record = this.terminals.start({ worktreePath: wt.path, kind: 'shell', title: '终端', cols: 80, rows: 24 });
    this._changed();
    return { ok: true, session: record, started: true, worktreePath: wt.path };
  }

  async refreshAgents() {
    const project = this.store.data.project;
    this.agents = await detectAgents({ cwd: project ? project.mainRepo : process.cwd() });
    this.agentsCheckedAt = Date.now();
    this.emit('changed');
    return { ok: true, agents: this.agents };
  }

  previewHandoff(input) {
    const { task, worktree, agent } = this._resolveHandoff(input || {});
    return {
      ok: true,
      task: { id: task.id, title: task.title, description: task.description },
      worktree: { path: worktree.path, branch: worktree.branch },
      agent: { id: agent.id, label: agent.label, command: agent.path || agent.command, version: agent.version },
      prompt: buildPrompt(task, worktree),
    };
  }

  _resolveHandoff(input) {
    const task = this.store.findTask(input.taskId);
    if (!task) throw fail('TASK_NOT_FOUND', '找不到这个任务。');
    if (!task.worktreePath) throw fail('TASK_NO_WORKTREE', '这个任务还没有指定目标工作区。', '在任务详情里选择一个工作区。');
    const worktree = this._requireUsableWorktree(task.worktreePath);
    const agent = agentById(this.agents, input.agentId);
    if (!agent) throw fail('AGENT_UNKNOWN', '请选择一个编码代理。');
    if (!agent.usable) {
      throw fail(
        'AGENT_UNAVAILABLE',
        `本机没有检测到「${agent.label}」的命令：${agent.command}`,
        '确认它已安装并且在 PATH 里，然后点「重新检测」。'
      );
    }
    return { task, worktree, agent };
  }

  /** 用户确认后才会走到这里：启动本机代理并把任务文本写进它的终端。 */
  startHandoff(input) {
    const payload = input || {};
    if (payload.confirmed !== true) {
      throw fail('CONFIRM_REQUIRED', '需要先确认，代理不会自动启动。');
    }
    const { task, worktree, agent } = this._resolveHandoff(payload);
    const prompt = buildPrompt(task, worktree);
    const command = agent.path || agent.command;

    let session;
    try {
      session = this.terminals.start({
        worktreePath: worktree.path,
        kind: 'agent',
        command,
        agentId: agent.id,
        title: agent.label,
        cols: payload.cols,
        rows: payload.rows,
      });
    } catch (err) {
      const record = this.store.addHandoff({
        taskId: task.id,
        taskTitle: task.title,
        worktreePath: worktree.path,
        agentId: agent.id,
        agentLabel: agent.label,
        command,
        status: 'failed',
        error: err && err.message ? err.message : '代理启动失败',
        prompt,
      });
      this._changed();
      return { ok: false, error: errorPayload(err), handoff: record };
    }

    const handoff = this.store.addHandoff({
      taskId: task.id,
      taskTitle: task.title,
      worktreePath: worktree.path,
      agentId: agent.id,
      agentLabel: agent.label,
      command,
      sessionId: session.id,
      status: 'started',
      prompt,
    });
    this.store.updateTask(task.id, { status: 'doing' });

    const timer = setTimeout(() => {
      this.handoffTimers.delete(session.id);
      if (!this.terminals.isAlive(session.id)) return;
      this.terminals.write(session.id, `${prompt}\r`);
      this.store.updateHandoff(handoff.id, { status: 'submitted' });
      this._changed();
    }, PROMPT_WRITE_DELAY);
    if (typeof timer.unref === 'function') timer.unref();
    this.handoffTimers.set(session.id, { timer, handoffId: handoff.id });

    this._changed();
    return { ok: true, handoff, session, worktreePath: worktree.path };
  }

  _onTerminalExit(id, info) {
    const pending = this.handoffTimers.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      this.handoffTimers.delete(id);
      const handoff = this.store.data.handoffs.find((item) => item.id === pending.handoffId);
      if (handoff && handoff.status === 'started') {
        this.store.updateHandoff(handoff.id, {
          status: 'failed',
          error: `代理在收到任务文本前就退出了（${info.reason}）`,
          endedAt: Date.now(),
        });
      }
    }
    const session = this.store.findSession(id);
    if (session && session.kind === 'agent') {
      const handoff = this.store.data.handoffs.find((item) => item.sessionId === id);
      if (handoff && handoff.status !== 'failed') {
        this.store.updateHandoff(handoff.id, { status: 'exited', endedAt: Date.now() });
      }
    }
    this.emit('terminal-exit', { id, info });
    this._changed();
  }

  /** 应用退出前：杀掉所有终端进程，并把会话记为已退出。 */
  shutdown() {
    for (const item of this.handoffTimers.values()) clearTimeout(item.timer);
    this.handoffTimers.clear();
    this.terminals.dispose();
    this.store.markRunningSessionsExited('应用已退出');
    try {
      this.store.save();
    } catch (err) {
      /* 退出阶段保存失败不再处理 */
    }
  }
}

module.exports = { WorkbenchService, buildPrompt, errorPayload, fail };
