'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const created = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

/** 建一个带一次提交的临时仓库；返回 { container, repo }。 */
function makeRepo(options) {
  const opts = options || {};
  const container = tempDir('halyard-case-');
  const repo = path.join(container, 'repo');
  fs.mkdirSync(repo);
  run(repo, ['init', '-b', opts.branch || 'main']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  run(repo, ['add', '.']);
  run(repo, ['commit', '-m', 'init']);
  return { container, repo, realRepo: fs.realpathSync(repo) };
}

function run(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      GIT_AUTHOR_NAME: 'Halyard Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Halyard Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }),
  });
}

function makeExecutable(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

function cleanup() {
  for (const dir of created.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* 清理失败不影响测试结论 */
    }
  }
}

process.on('exit', cleanup);

module.exports = { tempDir, makeRepo, run, makeExecutable, cleanup };
