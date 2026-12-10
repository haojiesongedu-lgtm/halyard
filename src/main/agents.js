'use strict';

// 本机编码代理探测：只做「命令是否存在 + 能否回答 --version」，
// 不启动任何交互式会话，也不联网。

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KNOWN_AGENTS = [
  { id: 'claude', label: 'Claude Code', command: 'claude' },
  { id: 'codex', label: 'Codex CLI', command: 'codex' },
  { id: 'qoder', label: 'Qoder CLI', command: 'qoderclicn' },
  { id: 'opencode', label: 'opencode', command: 'opencode' },
  { id: 'aider', label: 'aider', command: 'aider' },
  { id: 'gemini', label: 'Gemini CLI', command: 'gemini' },
];

function findExecutable(command, pathEnv) {
  const dirs = String(pathEnv || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (err) {
      /* 继续找下一个目录 */
    }
  }
  return null;
}

function probeVersion(command, cwd) {
  return new Promise((resolve) => {
    execFile(
      command,
      ['--version'],
      { cwd, timeout: 6000, maxBuffer: 1024 * 1024, env: Object.assign({}, process.env, { NO_COLOR: '1' }) },
      (error, stdout, stderr) => {
        if (error) {
          resolve('');
          return;
        }
        const text = `${stdout || ''}${stderr || ''}`;
        const line = text
          .split('\n')
          .map((item) => item.trim())
          .filter(Boolean)[0];
        resolve(line ? line.slice(0, 80) : '');
      }
    );
  });
}

/**
 * 从 Finder 或 Dock 启动时进程 PATH 很短，常见安装位置要补上，否则探测不到本机代理。
 * 设置 HALYARD_NO_PATH_FALLBACK=1 可以关掉这个补充（测试「本机没有代理」时用）。
 */
function defaultPathEnv() {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (process.env.HALYARD_NO_PATH_FALLBACK) return dirs.join(path.delimiter);
  const extra = [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const dir of extra) {
    if (!dirs.includes(dir)) dirs.push(dir);
  }
  return dirs.join(path.delimiter);
}

/**
 * @param {{pathEnv?: string, cwd?: string, probeVersions?: boolean}} options
 */
async function detectAgents(options) {
  const opts = options || {};
  const pathEnv = opts.pathEnv === undefined ? defaultPathEnv() : opts.pathEnv;
  const cwd = opts.cwd || process.cwd();
  const probeVersions = opts.probeVersions !== false;

  const found = KNOWN_AGENTS.map((agent) => {
    const binary = findExecutable(agent.command, pathEnv);
    return { id: agent.id, label: agent.label, command: agent.command, path: binary || '', version: '' };
  });

  if (probeVersions) {
    await Promise.all(
      found.map(async (agent) => {
        if (!agent.path) return;
        agent.version = await probeVersion(agent.path, cwd);
      })
    );
  }

  return found.map((agent) => ({
    id: agent.id,
    label: agent.label,
    command: agent.command,
    path: agent.path,
    version: agent.version,
    usable: Boolean(agent.path),
  }));
}

function agentById(agents, id) {
  return (agents || []).find((agent) => agent.id === id) || null;
}

module.exports = { KNOWN_AGENTS, detectAgents, findExecutable, probeVersion, agentById };
