'use strict';

// 终端会话管理：每个会话是一个真实的 node-pty 伪终端进程。
// 会话记录写进 Store，进程状态以内存里的 live 表为准。

const { EventEmitter } = require('node:events');
const path = require('node:path');
const pty = require('node-pty');

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

function clampDimension(value, fallback) {
  const num = Math.floor(Number(value));
  if (!Number.isFinite(num) || num < 1) return fallback;
  return Math.min(num, 1000);
}

function buildEnv(cwd) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith('ELECTRON_')) continue;
    if (key === 'NODE_OPTIONS') continue;
    env[key] = value;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.PWD = cwd;
  return env;
}

class TerminalManager extends EventEmitter {
  constructor(options) {
    super();
    this.store = options.store;
    this.live = new Map();
  }

  get defaultShell() {
    return process.env.SHELL || '/bin/zsh';
  }

  isAlive(id) {
    return this.live.has(id);
  }

  /**
   * 启动一个会话。shell 会话跑用户默认 shell；agent 会话跑指定的代理命令。
   */
  start(input) {
    const cwd = String(input.worktreePath || '').trim();
    if (!cwd) {
      const err = new Error('缺少工作区目录。');
      err.code = 'WORKTREE_REQUIRED';
      throw err;
    }
    const kind = input.kind === 'agent' ? 'agent' : 'shell';
    const cols = clampDimension(input.cols, DEFAULT_COLS);
    const rows = clampDimension(input.rows, DEFAULT_ROWS);
    const command = kind === 'agent' ? String(input.command || '').trim() : this.defaultShell;
    if (!command) {
      const err = new Error('缺少要启动的命令。');
      err.code = 'COMMAND_REQUIRED';
      throw err;
    }
    const args = Array.isArray(input.args) ? input.args.map(String) : [];

    let proc;
    try {
      proc = pty.spawn(command, args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd,
        env: buildEnv(cwd),
        useConpty: false,
      });
    } catch (err) {
      const wrapped = new Error(`终端启动失败：${err && err.message ? err.message : err}`);
      wrapped.code = 'PTY_SPAWN_FAILED';
      wrapped.detail = command;
      throw wrapped;
    }

    const record = this.store.addSession({
      id: input.id,
      worktreePath: cwd,
      kind,
      title: String(input.title || ''),
      agentId: String(input.agentId || ''),
      startedAt: Date.now(),
    });

    const live = { id: record.id, proc, pid: proc.pid, closing: false, killTimer: null, command };
    this.live.set(record.id, live);

    proc.onData((data) => this.emit('data', record.id, data));
    proc.onExit(({ exitCode, signal }) => {
      if (live.killTimer) clearTimeout(live.killTimer);
      this.live.delete(record.id);
      const reason = live.closing ? '终端已关闭' : signal ? `收到信号 ${signal}` : `退出码 ${exitCode}`;
      this.store.updateSession(record.id, {
        state: 'exited',
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        exitReason: reason,
        exitedAt: Date.now(),
      });
      this.emit('exit', record.id, { exitCode, signal, reason, closing: live.closing });
    });

    this.emit('started', record);
    return record;
  }

  write(id, data) {
    const live = this.live.get(id);
    if (!live) return false;
    try {
      live.proc.write(String(data));
      return true;
    } catch (err) {
      return false;
    }
  }

  resize(id, cols, rows) {
    const live = this.live.get(id);
    if (!live) return false;
    try {
      live.proc.resize(clampDimension(cols, DEFAULT_COLS), clampDimension(rows, DEFAULT_ROWS));
      return true;
    } catch (err) {
      return false;
    }
  }

  /** 关闭会话：先发 SIGHUP（shell 会把它转给子任务），1.5 秒后还没退出就 SIGKILL。 */
  close(id, options) {
    const live = this.live.get(id);
    if (!live) return false;
    live.closing = true;
    const force = Boolean(options && options.force);
    this._signal(live, force ? 'SIGKILL' : 'SIGHUP');
    if (!force && !live.killTimer) {
      live.killTimer = setTimeout(() => {
        this._signal(live, 'SIGKILL');
      }, 1500);
      if (typeof live.killTimer.unref === 'function') live.killTimer.unref();
    }
    return true;
  }

  _signal(live, signal) {
    try {
      live.proc.kill(signal);
    } catch (err) {
      /* 进程可能已经退出 */
    }
    // node-pty 的子进程是新会话的组长，顺带把整个进程组清掉，避免留下孤儿进程。
    try {
      process.kill(-live.pid, signal);
    } catch (err) {
      /* 进程组已经不存在 */
    }
  }

  dispose() {
    for (const id of Array.from(this.live.keys())) {
      this.close(id, { force: true });
    }
  }

  pidOf(id) {
    const live = this.live.get(id);
    return live ? live.pid : null;
  }
}

module.exports = { TerminalManager, buildEnv };
