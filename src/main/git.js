'use strict';

// Git CLI 封装：只通过 git 命令行读取和创建 worktree，不依赖任何第三方库。

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const GIT_BIN = 'git';
const DEFAULT_TIMEOUT = 20000;

class GitError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.name = 'GitError';
    this.code = code;
    this.detail = detail || '';
  }
}

function runGit(cwd, args, options) {
  const opts = options || {};
  return new Promise((resolve) => {
    execFile(
      GIT_BIN,
      args,
      {
        cwd,
        timeout: opts.timeout || DEFAULT_TIMEOUT,
        maxBuffer: 16 * 1024 * 1024,
        env: Object.assign({}, process.env, {
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
          LC_ALL: 'C',
        }),
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, code: 0, stdout: stdout || '', stderr: stderr || '' });
          return;
        }
        if (error.code === 'ENOENT') {
          resolve({ ok: false, code: -1, stdout: '', stderr: '找不到 git 可执行文件', missing: true });
          return;
        }
        resolve({
          ok: false,
          code: typeof error.code === 'number' ? error.code : 1,
          stdout: stdout || '',
          stderr: (stderr || '').trim() || error.message,
          timedOut: error.killed === true,
        });
      }
    );
  });
}

function firstLine(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)[0];
}

function stripFatal(text) {
  return String(text || '')
    .split('\n')
    .map((line) => line.replace(/^(fatal|error):\s*/i, '').trim())
    .filter(Boolean)
    .join('\n');
}

/** 把 `git worktree list --porcelain` 的输出解析成结构化列表。 */
function parseWorktreePorcelain(text) {
  const entries = [];
  let current = null;
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) {
      if (current) entries.push(current);
      current = null;
      continue;
    }
    const spaceAt = line.indexOf(' ');
    const key = spaceAt === -1 ? line : line.slice(0, spaceAt);
    const value = spaceAt === -1 ? '' : line.slice(spaceAt + 1);
    if (key === 'worktree') {
      if (current) entries.push(current);
      current = {
        path: value,
        head: '',
        branch: '',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      };
      continue;
    }
    if (!current) continue;
    if (key === 'HEAD') current.head = value;
    else if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
    else if (key === 'detached') current.detached = true;
    else if (key === 'bare') current.bare = true;
    else if (key === 'locked') current.locked = true;
    else if (key === 'prunable') current.prunable = true;
  }
  if (current) entries.push(current);
  return entries;
}

/** 解析 `git status --porcelain=v1 --branch` 的首行，得到分支、上游与领先/落后。 */
function parseBranchLine(line) {
  const result = { branch: '', upstream: '', ahead: 0, behind: 0, noBranch: false };
  const body = String(line || '').replace(/^##\s*/, '').trim();
  if (!body) return result;
  const bracket = body.match(/\[([^\]]+)\]\s*$/);
  const withoutBracket = bracket ? body.slice(0, bracket.index).trim() : body;
  if (bracket) {
    for (const part of bracket[1].split(',')) {
      const item = part.trim();
      const ahead = item.match(/^ahead\s+(\d+)$/);
      const behind = item.match(/^behind\s+(\d+)$/);
      if (ahead) result.ahead = Number(ahead[1]);
      if (behind) result.behind = Number(behind[1]);
    }
  }
  if (/^HEAD \(no branch\)$/.test(withoutBracket)) {
    result.noBranch = true;
    return result;
  }
  const [branch, upstream] = withoutBracket.split('...');
  result.branch = (branch || '').trim();
  result.upstream = (upstream || '').trim();
  return result;
}

/** 给工作区生成一句人能读懂的状态描述。 */
function statusLabel(wt) {
  if (wt.missing) return '目录已丢失';
  if (wt.bare) return '裸仓库';
  if (wt.state === 'unreadable') return '状态读取失败';
  if (wt.detached) return '游离 HEAD';
  if (wt.locked) return '已锁定';
  if (wt.prunable) return '可清理';
  const parts = [];
  if (wt.changes > 0) parts.push(`${wt.changes} 处改动`);
  else parts.push('干净');
  if (wt.ahead > 0) parts.push(`领先 ${wt.ahead}`);
  if (wt.behind > 0) parts.push(`落后 ${wt.behind}`);
  return parts.join(' · ');
}

function branchLabel(wt) {
  if (wt.bare) return '（裸仓库）';
  if (wt.detached || !wt.branch) return '游离 HEAD';
  return wt.branch;
}

async function enrichWorktree(wt) {
  const info = Object.assign({}, wt, {
    branch: wt.branch || '',
    branchLabel: branchLabel(wt),
    changes: 0,
    untracked: 0,
    dirty: false,
    ahead: 0,
    behind: 0,
    upstream: '',
    missing: false,
    state: 'ok',
    statusError: '',
    statusLabel: '',
  });

  if (!fs.existsSync(info.path)) {
    info.missing = true;
    info.state = 'missing';
    info.statusLabel = statusLabel(info);
    return info;
  }
  if (info.bare) {
    info.statusLabel = statusLabel(info);
    return info;
  }

  const res = await runGit(info.path, ['status', '--porcelain=v1', '--branch'], { timeout: 15000 });
  if (!res.ok) {
    info.state = 'unreadable';
    info.statusError = stripFatal(res.stderr);
    info.statusLabel = statusLabel(info);
    return info;
  }
  const lines = res.stdout.split('\n').filter((line) => line.trim() !== '');
  const hasHeader = lines.length > 0 && lines[0].startsWith('##');
  const header = parseBranchLine(hasHeader ? lines[0] : '');
  const fileLines = hasHeader ? lines.slice(1) : lines;
  info.changes = fileLines.length;
  info.untracked = fileLines.filter((line) => line.startsWith('??')).length;
  info.dirty = info.changes > 0;
  info.ahead = header.ahead;
  info.behind = header.behind;
  info.upstream = header.upstream;
  if (!info.branch && header.branch) info.branch = header.branch;
  if (header.noBranch) info.detached = true;
  info.branchLabel = branchLabel(info);
  info.statusLabel = statusLabel(info);
  return info;
}

/** 判断一个目录是否是 Git 仓库，并返回主仓库路径。 */
async function inspectDirectory(dir) {
  const target = path.resolve(String(dir || '').trim());
  if (!target) {
    return { ok: false, code: 'DIR_REQUIRED', message: '请填写或选择一个目录。', path: '' };
  }
  let stat;
  try {
    stat = fs.statSync(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        ok: false,
        code: 'DIR_NOT_FOUND',
        message: `目录不存在：${target}`,
        hint: '检查路径是否写错，或改用「选择目录」。',
        path: target,
      };
    }
    return {
      ok: false,
      code: 'DIR_UNREADABLE',
      message: `无法读取该目录：${target}`,
      hint: err && err.message ? err.message : '',
      path: target,
    };
  }
  if (!stat.isDirectory()) {
    return {
      ok: false,
      code: 'NOT_A_DIRECTORY',
      message: `这不是一个目录：${target}`,
      hint: '请选择仓库所在的文件夹，而不是文件。',
      path: target,
    };
  }

  const inside = await runGit(target, ['rev-parse', '--is-inside-work-tree'], { timeout: 10000 });
  if (inside.missing) {
    return {
      ok: false,
      code: 'GIT_MISSING',
      message: '本机找不到 git 可执行文件。',
      hint: '安装 Git 后重试，或在终端里确认 git 可用。',
      path: target,
    };
  }
  if (!inside.ok || inside.stdout.trim() !== 'true') {
    return {
      ok: false,
      code: 'NOT_A_REPO',
      message: '该目录不是 Git 仓库。',
      hint: '请选择包含 .git 的目录；如果还没有仓库，先在终端里执行 git init。',
      path: target,
      detail: stripFatal(inside.stderr),
    };
  }

  const common = await runGit(target, ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    timeout: 10000,
  });
  if (!common.ok) {
    return {
      ok: false,
      code: 'GIT_FAILED',
      message: '读取仓库信息失败。',
      hint: stripFatal(common.stderr),
      path: target,
    };
  }
  const commonDir = common.stdout.trim();
  const mainRepo = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;

  const top = await runGit(target, ['rev-parse', '--show-toplevel'], { timeout: 10000 });
  return {
    ok: true,
    path: target,
    mainRepo,
    mainRepoName: path.basename(mainRepo),
    toplevel: top.ok ? top.stdout.trim() : target,
  };
}

async function listWorktrees(mainRepo) {
  const res = await runGit(mainRepo, ['worktree', 'list', '--porcelain']);
  if (!res.ok) {
    throw new GitError('GIT_FAILED', '读取 worktree 列表失败。', stripFatal(res.stderr));
  }
  const parsed = parseWorktreePorcelain(res.stdout);
  return Promise.all(parsed.map(enrichWorktree));
}

function sanitizeBranchToDir(branch) {
  return String(branch)
    .replace(/^\/+|\/+$/g, '')
    .replace(/[\\/]+/g, '-')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^-+/, '')
    .slice(0, 80) || 'worktree';
}

function defaultWorktreePath(mainRepo, branch) {
  return path.join(path.dirname(mainRepo), `${path.basename(mainRepo)}-worktrees`, sanitizeBranchToDir(branch));
}

function isDirectoryEmpty(dir) {
  try {
    return fs.readdirSync(dir).length === 0;
  } catch (err) {
    return false;
  }
}

/**
 * 创建一个绑定新分支的 worktree。任何失败都返回带中文说明的 GitError。
 * @param {string} mainRepo 主仓库路径
 * @param {{branch: string, targetPath?: string, baseRef?: string}} options
 */
async function createWorktree(mainRepo, options) {
  const branch = String((options && options.branch) || '').trim();
  const baseRef = String((options && options.baseRef) || '').trim();
  if (!branch) {
    throw new GitError('BRANCH_REQUIRED', '请填写新分支名。');
  }

  const format = await runGit(mainRepo, ['check-ref-format', '--branch', branch], { timeout: 10000 });
  if (!format.ok) {
    throw new GitError(
      'BRANCH_INVALID',
      `分支名不合法：${branch}`,
      '分支名不能包含空格、~、^、:、?、*、[、\\，也不能以 - 或 . 结尾。'
    );
  }

  const exists = await runGit(mainRepo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    timeout: 10000,
  });
  if (exists.ok) {
    throw new GitError(
      'BRANCH_EXISTS',
      `分支「${branch}」已经存在，不能再用它创建新分支。`,
      '换一个分支名，或者直接在工作区列表里选用已有的工作区。'
    );
  }

  if (baseRef) {
    const base = await runGit(mainRepo, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], {
      timeout: 10000,
    });
    if (!base.ok) {
      throw new GitError('BASE_NOT_FOUND', `基准引用不存在：${baseRef}`, '留空则从当前 HEAD 派生新分支。');
    }
  }

  const targetPath = path.resolve(String((options && options.targetPath) || '').trim() || defaultWorktreePath(mainRepo, branch));

  if (fs.existsSync(targetPath)) {
    const stat = fs.statSync(targetPath);
    if (!stat.isDirectory()) {
      throw new GitError('PATH_NOT_DIRECTORY', `目标路径已存在且不是目录：${targetPath}`);
    }
    if (!isDirectoryEmpty(targetPath)) {
      throw new GitError(
        'PATH_NOT_EMPTY',
        `目标目录已存在且不是空目录：${targetPath}`,
        '请换一个目标目录，或先手动清空它。'
      );
    }
  } else {
    try {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    } catch (err) {
      throw new GitError('PATH_UNWRITABLE', `无法创建目标目录：${path.dirname(targetPath)}`, err && err.message);
    }
  }

  const args = ['worktree', 'add', '-b', branch, targetPath];
  if (baseRef) args.push(baseRef);
  const res = await runGit(mainRepo, args, { timeout: 60000 });
  if (!res.ok) {
    const stderr = stripFatal(res.stderr);
    if (/already exists/i.test(stderr)) {
      throw new GitError('BRANCH_EXISTS', `分支「${branch}」已经存在，不能再用它创建新分支。`, '换一个分支名再试。');
    }
    if (/already used by worktree/i.test(stderr)) {
      throw new GitError('BRANCH_IN_USE', `分支「${branch}」已被另一个工作区占用。`, stderr);
    }
    if (/invalid reference|not a valid reference|unknown revision/i.test(stderr)) {
      throw new GitError('BASE_NOT_FOUND', `基准引用不存在：${baseRef || 'HEAD'}`, stderr);
    }
    if (/permission denied/i.test(stderr)) {
      throw new GitError('PERMISSION_DENIED', '没有权限写入目标目录。', stderr);
    }
    if (res.timedOut) {
      throw new GitError('GIT_TIMEOUT', '创建工作区超时。', '仓库可能很大，或者磁盘响应慢，可以再试一次。');
    }
    throw new GitError('GIT_FAILED', '创建工作区失败。', stderr || 'git 没有返回更多信息。');
  }

  const head = await runGit(targetPath, ['rev-parse', 'HEAD'], { timeout: 10000 });
  return {
    path: targetPath,
    branch,
    head: head.ok ? head.stdout.trim() : '',
    output: res.stderr.trim() || res.stdout.trim(),
  };
}

module.exports = {
  GitError,
  runGit,
  parseWorktreePorcelain,
  parseBranchLine,
  statusLabel,
  branchLabel,
  inspectDirectory,
  listWorktrees,
  createWorktree,
  defaultWorktreePath,
  sanitizeBranchToDir,
};
