'use strict';

// 本地持久化：一个 JSON 文件保存项目、工作区索引、任务、交接记录和终端会话。
// 写入用「临时文件 + rename」，避免写到一半时应用被杀掉导致文件损坏。

const fs = require('node:fs');
const path = require('node:path');

const SCHEMA_VERSION = 1;

function defaults() {
  return {
    version: SCHEMA_VERSION,
    seq: 0,
    project: null,
    worktrees: [],
    selectedWorktree: null,
    tasks: [],
    handoffs: [],
    sessions: [],
  };
}

const TASK_STATUSES = ['todo', 'doing', 'done', 'blocked'];

// 交接记录只写应用能观测到的状态：代理启动、代理退出、启动失败。
const HANDOFF_STATUSES = ['started', 'exited', 'failed'];

function handoffStatus(value) {
  return HANDOFF_STATUSES.includes(value) ? value : 'started';
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalize(raw) {
  const data = defaults();
  if (!raw || typeof raw !== 'object') return data;
  data.seq = Number.isFinite(raw.seq) ? raw.seq : 0;
  if (raw.project && typeof raw.project === 'object' && typeof raw.project.mainRepo === 'string') {
    data.project = {
      mainRepo: raw.project.mainRepo,
      name: String(raw.project.name || path.basename(raw.project.mainRepo)),
      path: String(raw.project.path || raw.project.mainRepo),
    };
  }
  data.worktrees = asArray(raw.worktrees)
    .filter((wt) => wt && typeof wt.path === 'string')
    .map((wt) => ({
      path: wt.path,
      branch: String(wt.branch || ''),
      lastSeenAt: Number(wt.lastSeenAt) || 0,
    }));
  data.selectedWorktree = typeof raw.selectedWorktree === 'string' ? raw.selectedWorktree : null;
  data.tasks = asArray(raw.tasks)
    .filter((task) => task && typeof task.id === 'string' && typeof task.title === 'string')
    .map((task) => ({
      id: task.id,
      title: task.title,
      description: String(task.description || ''),
      worktreePath: String(task.worktreePath || ''),
      status: TASK_STATUSES.includes(task.status) ? task.status : 'todo',
      createdAt: Number(task.createdAt) || Date.now(),
      updatedAt: Number(task.updatedAt) || Date.now(),
    }));
  data.handoffs = asArray(raw.handoffs)
    .filter((item) => item && typeof item.id === 'string')
    .map((item) => ({
      id: item.id,
      taskId: String(item.taskId || ''),
      taskTitle: String(item.taskTitle || ''),
      worktreePath: String(item.worktreePath || ''),
      agentId: String(item.agentId || ''),
      agentLabel: String(item.agentLabel || ''),
      command: String(item.command || ''),
      sessionId: String(item.sessionId || ''),
      status: handoffStatus(item.status),
      error: String(item.error || ''),
      prompt: String(item.prompt || ''),
      createdAt: Number(item.createdAt) || Date.now(),
      endedAt: Number(item.endedAt) || 0,
    }));
  data.sessions = asArray(raw.sessions)
    .filter((item) => item && typeof item.id === 'string' && typeof item.worktreePath === 'string')
    .map((item) => ({
      id: item.id,
      worktreePath: item.worktreePath,
      kind: item.kind === 'agent' ? 'agent' : 'shell',
      title: String(item.title || ''),
      agentId: String(item.agentId || ''),
      state: item.state === 'exited' ? 'exited' : 'running',
      exitCode: item.exitCode === null || item.exitCode === undefined ? null : Number(item.exitCode),
      exitReason: String(item.exitReason || ''),
      startedAt: Number(item.startedAt) || Date.now(),
      exitedAt: Number(item.exitedAt) || 0,
    }));
  return data;
}

class Store {
  constructor(file) {
    this.file = file;
    this.data = defaults();
    this.loadWarning = '';
  }

  load() {
    this.loadWarning = '';
    let text;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return this;
      this.loadWarning = `读取本地记录失败（${err && err.message ? err.message : err}），已从空状态开始。`;
      return this;
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      const backup = `${this.file}.corrupt-${Date.now()}`;
      try {
        fs.copyFileSync(this.file, backup);
      } catch (copyErr) {
        /* 备份失败不影响继续启动 */
      }
      this.loadWarning = `本地记录文件已损坏，已备份为 ${path.basename(backup)} 并从空状态开始。`;
      return this;
    }
    this.data = normalize(raw);
    return this;
  }

  save() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, this.file);
  }

  nextId(prefix) {
    this.data.seq += 1;
    return `${prefix}_${Date.now().toString(36)}_${this.data.seq}`;
  }

  setProject(project) {
    this.data.project = project;
    this.data.worktrees = [];
    this.data.selectedWorktree = null;
    return this;
  }

  clearProject() {
    this.data.project = null;
    this.data.worktrees = [];
    this.data.selectedWorktree = null;
    return this;
  }

  setWorktrees(list) {
    const now = Date.now();
    this.data.worktrees = list.map((wt) => ({
      path: wt.path,
      branch: String(wt.branch || ''),
      lastSeenAt: now,
    }));
    const stillThere = this.data.worktrees.some((wt) => wt.path === this.data.selectedWorktree);
    if (!stillThere) {
      this.data.selectedWorktree = this.data.worktrees.length ? this.data.worktrees[0].path : null;
    }
    return this;
  }

  selectWorktree(worktreePath) {
    this.data.selectedWorktree = worktreePath;
    return this;
  }

  findTask(id) {
    return this.data.tasks.find((task) => task.id === id) || null;
  }

  addTask(input) {
    const now = Date.now();
    const task = {
      id: this.nextId('task'),
      title: String(input.title || '').trim(),
      description: String(input.description || ''),
      worktreePath: String(input.worktreePath || ''),
      status: TASK_STATUSES.includes(input.status) ? input.status : 'todo',
      createdAt: now,
      updatedAt: now,
    };
    this.data.tasks.unshift(task);
    return task;
  }

  updateTask(id, patch) {
    const task = this.findTask(id);
    if (!task) return null;
    if (typeof patch.title === 'string') task.title = patch.title.trim();
    if (typeof patch.description === 'string') task.description = patch.description;
    if (typeof patch.worktreePath === 'string') task.worktreePath = patch.worktreePath;
    if (TASK_STATUSES.includes(patch.status)) task.status = patch.status;
    task.updatedAt = Date.now();
    return task;
  }

  removeTask(id) {
    const index = this.data.tasks.findIndex((task) => task.id === id);
    if (index === -1) return false;
    this.data.tasks.splice(index, 1);
    return true;
  }

  addHandoff(input) {
    const record = {
      id: this.nextId('handoff'),
      taskId: String(input.taskId || ''),
      taskTitle: String(input.taskTitle || ''),
      worktreePath: String(input.worktreePath || ''),
      agentId: String(input.agentId || ''),
      agentLabel: String(input.agentLabel || ''),
      command: String(input.command || ''),
      sessionId: String(input.sessionId || ''),
      status: handoffStatus(input.status),
      error: String(input.error || ''),
      prompt: String(input.prompt || ''),
      createdAt: Date.now(),
      endedAt: 0,
    };
    this.data.handoffs.unshift(record);
    return record;
  }

  updateHandoff(id, patch) {
    const record = this.data.handoffs.find((item) => item.id === id);
    if (!record) return null;
    if (typeof patch.status === 'string') record.status = handoffStatus(patch.status);
    if (typeof patch.error === 'string') record.error = patch.error;
    if (typeof patch.sessionId === 'string') record.sessionId = patch.sessionId;
    if (patch.endedAt) record.endedAt = patch.endedAt;
    return record;
  }

  findSession(id) {
    return this.data.sessions.find((item) => item.id === id) || null;
  }

  addSession(input) {
    const record = {
      id: input.id || this.nextId('session'),
      worktreePath: String(input.worktreePath || ''),
      kind: input.kind === 'agent' ? 'agent' : 'shell',
      title: String(input.title || ''),
      agentId: String(input.agentId || ''),
      state: 'running',
      exitCode: null,
      exitReason: '',
      startedAt: Number(input.startedAt) || Date.now(),
      exitedAt: 0,
    };
    this.data.sessions.push(record);
    return record;
  }

  updateSession(id, patch) {
    const record = this.findSession(id);
    if (!record) return null;
    Object.assign(record, patch);
    return record;
  }

  removeSession(id) {
    const index = this.data.sessions.findIndex((item) => item.id === id);
    if (index === -1) return false;
    this.data.sessions.splice(index, 1);
    return true;
  }

  /** 应用重启时调用：上次运行期间还开着的会话此刻都已不存在。 */
  markRunningSessionsExited(reason) {
    const now = Date.now();
    let count = 0;
    for (const session of this.data.sessions) {
      if (session.state !== 'running') continue;
      session.state = 'exited';
      session.exitedAt = now;
      session.exitReason = reason || '应用已退出';
      count += 1;
    }
    return count;
  }

  sessionsForWorktree(worktreePath) {
    return this.data.sessions.filter((item) => item.worktreePath === worktreePath);
  }

  /**
   * 重启后调用：交接记录里还写着「已启动」的，如果它绑定的会话已经不在了，
   * 就改成「已退出」。应用看不到用户有没有真的提交任务文本，所以不保留这类状态。
   */
  reconcileHandoffs() {
    const now = Date.now();
    let count = 0;
    for (const record of this.data.handoffs) {
      if (record.status !== 'started') continue;
      const session = record.sessionId ? this.findSession(record.sessionId) : null;
      if (session && session.state !== 'exited') continue;
      record.status = 'exited';
      record.endedAt = (session && session.exitedAt) || now;
      count += 1;
    }
    return count;
  }
}

module.exports = { Store, defaults, TASK_STATUSES, HANDOFF_STATUSES, SCHEMA_VERSION };
