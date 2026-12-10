'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { detectAgents, findExecutable } = require('../../src/main/agents');
const { tempDir, makeExecutable } = require('./helpers');

test('PATH 里有可执行文件时判定为可用，并读出版本', async () => {
  const bin = tempDir('halyard-bin-');
  makeExecutable(bin, 'claude', '#!/bin/sh\necho "1.2.3 (fake)"\n');
  makeExecutable(bin, 'codex', '#!/bin/sh\necho "codex 0.9"\n');

  const agents = await detectAgents({ pathEnv: bin, cwd: bin });
  const claude = agents.find((agent) => agent.id === 'claude');
  const codex = agents.find((agent) => agent.id === 'codex');
  const aider = agents.find((agent) => agent.id === 'aider');

  assert.equal(claude.usable, true);
  assert.equal(claude.path, path.join(bin, 'claude'));
  assert.match(claude.version, /1\.2\.3/);
  assert.equal(codex.usable, true);
  assert.equal(aider.usable, false);
  assert.equal(aider.path, '');
});

test('PATH 为空时没有任何可用代理', async () => {
  const agents = await detectAgents({ pathEnv: '', cwd: process.cwd() });
  assert.equal(agents.length, 6);
  assert.equal(agents.filter((agent) => agent.usable).length, 0);
});

test('没有执行权限的文件不算可用', async () => {
  const bin = tempDir('halyard-bin-');
  const file = path.join(bin, 'claude');
  fs.writeFileSync(file, '#!/bin/sh\necho hi\n', { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  assert.equal(findExecutable('claude', bin), null);
  const agents = await detectAgents({ pathEnv: bin, probeVersions: false });
  assert.equal(agents.find((agent) => agent.id === 'claude').usable, false);
});

test('命令存在但 --version 失败时仍然算可用，版本留空', async () => {
  const bin = tempDir('halyard-bin-');
  makeExecutable(bin, 'opencode', '#!/bin/sh\nexit 3\n');
  const agents = await detectAgents({ pathEnv: bin, cwd: bin });
  const agent = agents.find((item) => item.id === 'opencode');
  assert.equal(agent.usable, true);
  assert.equal(agent.version, '');
});
