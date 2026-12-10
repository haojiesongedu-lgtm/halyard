'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const git = require('../../src/main/git');
const { makeRepo, run, tempDir } = require('./helpers');

test('parseWorktreePorcelain 解析主工作区、分支和游离 HEAD', () => {
  const text = [
    'worktree /tmp/repo',
    'HEAD abc123',
    'branch refs/heads/main',
    '',
    'worktree /tmp/repo-worktrees/feat',
    'HEAD def456',
    'branch refs/heads/feat/login',
    '',
    'worktree /tmp/repo-worktrees/detached',
    'HEAD 999999',
    'detached',
    '',
  ].join('\n');

  const list = git.parseWorktreePorcelain(text);
  assert.equal(list.length, 3);
  assert.deepEqual(list[0], {
    path: '/tmp/repo',
    head: 'abc123',
    branch: 'main',
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
  });
  assert.equal(list[1].branch, 'feat/login');
  assert.equal(list[2].detached, true);
});

test('parseBranchLine 解析上游与领先落后', () => {
  assert.deepEqual(git.parseBranchLine('## main'), {
    branch: 'main',
    upstream: '',
    ahead: 0,
    behind: 0,
    noBranch: false,
  });
  assert.deepEqual(git.parseBranchLine('## main...origin/main [ahead 2, behind 1]'), {
    branch: 'main',
    upstream: 'origin/main',
    ahead: 2,
    behind: 1,
    noBranch: false,
  });
  assert.equal(git.parseBranchLine('## HEAD (no branch)').noBranch, true);
});

test('statusLabel 给出中文状态描述', () => {
  assert.equal(git.statusLabel({ changes: 0 }), '干净');
  assert.equal(git.statusLabel({ changes: 3, ahead: 1 }), '3 处改动 · 领先 1');
  assert.equal(git.statusLabel({ missing: true }), '目录已丢失');
  assert.equal(git.statusLabel({ detached: true }), '游离 HEAD');
  assert.equal(git.statusLabel({ bare: true }), '裸仓库');
});

test('inspectDirectory 区分目录不存在、不是目录、不是仓库、正常仓库', async () => {
  const missing = await git.inspectDirectory('/tmp/halyard-does-not-exist-9f1c');
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'DIR_NOT_FOUND');
  assert.match(missing.message, /目录不存在/);

  const { container, repo, realRepo } = makeRepo();
  const file = path.join(container, 'a-file.txt');
  fs.writeFileSync(file, 'x');
  const notDir = await git.inspectDirectory(file);
  assert.equal(notDir.code, 'NOT_A_DIRECTORY');

  const plain = tempDir('halyard-plain-');
  const notRepo = await git.inspectDirectory(plain);
  assert.equal(notRepo.ok, false);
  assert.equal(notRepo.code, 'NOT_A_REPO');
  assert.match(notRepo.message, /不是 Git 仓库/);

  const ok = await git.inspectDirectory(repo);
  assert.equal(ok.ok, true);
  assert.equal(fs.realpathSync(ok.mainRepo), realRepo);
  assert.equal(ok.mainRepoName, 'repo');
});

test('listWorktrees 列出真实 worktree 并带状态', async () => {
  const { repo } = makeRepo();
  const list = await git.listWorktrees(repo);
  assert.equal(list.length, 1);
  assert.equal(list[0].branch, 'main');
  assert.equal(list[0].changes, 0);
  assert.equal(list[0].statusLabel, '干净');
  assert.equal(list[0].missing, false);

  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x');
  const dirty = await git.listWorktrees(repo);
  assert.equal(dirty[0].changes, 1);
  assert.equal(dirty[0].dirty, true);
  assert.equal(dirty[0].untracked, 1);
  assert.match(dirty[0].statusLabel, /1 处改动/);

  run(repo, ['worktree', 'add', '-b', 'feat/second', path.join(path.dirname(repo), 'repo-worktrees', 'feat-second')]);
  const two = await git.listWorktrees(repo);
  assert.equal(two.length, 2);
  assert.deepEqual(
    two.map((wt) => wt.branch).sort(),
    ['feat/second', 'main']
  );
});

test('createWorktree 创建绑定新分支的隔离工作区', async () => {
  const { repo, container } = makeRepo();
  const created = await git.createWorktree(repo, { branch: 'feat/login' });
  assert.equal(created.branch, 'feat/login');
  assert.equal(created.path, path.join(container, 'repo-worktrees', 'feat-login'));
  assert.ok(fs.existsSync(path.join(created.path, 'README.md')));

  const branch = run(created.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  assert.equal(branch, 'feat/login');

  const list = await git.listWorktrees(repo);
  assert.equal(list.length, 2);
});

test('createWorktree 拒绝重复分支并给出中文提示', async () => {
  const { repo } = makeRepo();
  await git.createWorktree(repo, { branch: 'feat/dup' });
  await assert.rejects(
    () => git.createWorktree(repo, { branch: 'feat/dup' }),
    (err) => {
      assert.equal(err.code, 'BRANCH_EXISTS');
      assert.match(err.message, /已经存在/);
      return true;
    }
  );
});

test('createWorktree 拒绝空分支、非法分支名、已存在的目标目录和不存在的基准', async () => {
  const { repo, container } = makeRepo();

  await assert.rejects(() => git.createWorktree(repo, { branch: '   ' }), (err) => {
    assert.equal(err.code, 'BRANCH_REQUIRED');
    return true;
  });

  await assert.rejects(() => git.createWorktree(repo, { branch: 'bad name' }), (err) => {
    assert.equal(err.code, 'BRANCH_INVALID');
    assert.match(err.message, /不合法/);
    return true;
  });

  const occupied = path.join(container, 'occupied');
  fs.mkdirSync(occupied);
  fs.writeFileSync(path.join(occupied, 'keep.txt'), 'x');
  await assert.rejects(() => git.createWorktree(repo, { branch: 'feat/x', targetPath: occupied }), (err) => {
    assert.equal(err.code, 'PATH_NOT_EMPTY');
    return true;
  });

  await assert.rejects(() => git.createWorktree(repo, { branch: 'feat/y', baseRef: 'no-such-ref' }), (err) => {
    assert.equal(err.code, 'BASE_NOT_FOUND');
    return true;
  });
});

test('createWorktree 支持指定基准引用', async () => {
  const { repo } = makeRepo();
  run(repo, ['checkout', '-b', 'base-branch']);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  run(repo, ['add', '.']);
  run(repo, ['commit', '-m', 'base commit']);
  run(repo, ['checkout', 'main']);

  const created = await git.createWorktree(repo, { branch: 'feat/from-base', baseRef: 'base-branch' });
  assert.ok(fs.existsSync(path.join(created.path, 'base.txt')));
});
