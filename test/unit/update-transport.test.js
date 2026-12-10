'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  createGhTransport,
  createFixtureTransport,
  interpretGhResult,
  normalizeRelease,
  pickLatestRelease,
} = require('../../src/main/update-transport');
const { tempDir, makeExecutable } = require('./helpers');

const REPO = { owner: 'haojiesongedu-lgtm', repo: 'halyard' };

function response(status, body) {
  const text = { 200: 'OK', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' }[status] || '';
  return `HTTP/2.0 ${status} ${text}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify(body)}`;
}

function release(overrides) {
  return Object.assign(
    {
      tag_name: 'v0.1.1',
      name: 'Halyard v0.1.1',
      body: '更新说明',
      published_at: '2026-12-10T15:28:48Z',
      html_url: 'https://github.com/haojiesongedu-lgtm/halyard/releases/tag/v0.1.1',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: 'Halyard-0.1.1-mac-arm64.zip',
          size: 1024,
          browser_download_url:
            'https://github.com/haojiesongedu-lgtm/halyard/releases/download/v0.1.1/Halyard-0.1.1-mac-arm64.zip',
        },
      ],
    },
    overrides || {}
  );
}

/* ---------------- 失败分类 ---------------- */

test('200 响应解析出 Release 列表', () => {
  const result = interpretGhResult({ code: 0, stdout: response(200, [release()]), stderr: '' });
  assert.equal(result.ok, true);
  assert.equal(result.releases.length, 1);
  assert.equal(result.releases[0].tag_name, 'v0.1.1');
});

test('没有 --include 的旧版 gh 也能解析', () => {
  const result = interpretGhResult({ code: 0, stdout: JSON.stringify([release()]), stderr: '' });
  assert.equal(result.ok, true);
  assert.equal(result.releases.length, 1);
});

test('私有仓库返回 404 归为无访问权限', () => {
  const result = interpretGhResult({
    code: 1,
    stdout: response(404, { message: 'Not Found', status: '404' }),
    stderr: 'gh: Not Found (HTTP 404)',
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'no-access');
  assert.match(result.message, /没有访问这个仓库的权限/);
});

test('403 归为无访问权限', () => {
  const result = interpretGhResult({
    code: 1,
    stdout: response(403, { message: 'Forbidden' }),
    stderr: 'gh: Forbidden (HTTP 403)',
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'no-access');
});

test('没有状态行但 stderr 带 HTTP 404 时同样归为无访问权限', () => {
  const result = interpretGhResult({ code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' });
  assert.equal(result.status, 'no-access');
});

test('401 归为 gh 未登录', () => {
  const result = interpretGhResult({
    code: 1,
    stdout: response(401, { message: 'Bad credentials' }),
    stderr: 'gh: Bad credentials (HTTP 401)',
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'not-authenticated');
});

test('gh 提示先登录时归为 gh 未登录', () => {
  const result = interpretGhResult({
    code: 4,
    stdout: '',
    stderr: 'To get started with GitHub CLI, please run:  gh auth login\n',
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'not-authenticated');
  assert.match(result.message, /gh 还没有登录/);
});

test('网络失败归为检查失败并带上原因', () => {
  const result = interpretGhResult({
    code: 1,
    stdout: '',
    stderr: 'dial tcp: lookup api.github.com: no such host',
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /no such host/);
});

test('调用超时归为检查失败', () => {
  const result = interpretGhResult({ code: 1, stdout: '', stderr: '', error: Object.assign(new Error('killed'), { killed: true }) });
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /超时/);
});

test('gh 突然不存在时归为本机没有 gh', () => {
  const result = interpretGhResult({ code: 1, stdout: '', stderr: '', error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) });
  assert.equal(result.status, 'no-gh');
});

test('返回内容不是 JSON 时归为检查失败', () => {
  const result = interpretGhResult({ code: 0, stdout: 'HTTP/2.0 200 OK\r\n\r\n<html>nope</html>', stderr: '' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /JSON/);
});

/* ---------------- gh 传输 ---------------- */

test('PATH 里没有 gh 时归为本机没有 gh，且不启动任何子进程', async () => {
  const bin = tempDir('halyard-nogh-');
  let called = 0;
  const transport = createGhTransport({
    repo: REPO,
    pathEnv: bin,
    run: async () => {
      called += 1;
      return { code: 0, stdout: '[]', stderr: '' };
    },
  });
  const result = await transport.fetchReleases();
  assert.equal(result.ok, false);
  assert.equal(result.status, 'no-gh');
  assert.equal(called, 0);
});

test('调用 gh api 读取 Release 列表，且不附加任何凭据', async () => {
  const bin = tempDir('halyard-gh-');
  const gh = makeExecutable(bin, 'gh', '#!/bin/sh\nexit 0\n');
  const calls = [];
  const transport = createGhTransport({
    repo: REPO,
    pathEnv: bin,
    run: async (command, args, options) => {
      calls.push({ command, args, options });
      return { code: 0, stdout: response(200, [release()]), stderr: '' };
    },
  });
  const result = await transport.fetchReleases();
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, gh);
  assert.deepEqual(calls[0].args, ['api', '--include', 'repos/haojiesongedu-lgtm/halyard/releases?per_page=30']);
  const added = Object.keys(calls[0].options.env).filter((key) => !(key in process.env)).sort();
  assert.deepEqual(added, ['GH_PAGER', 'GH_PROMPT_DISABLED', 'NO_COLOR']);
  assert.equal(calls[0].options.env.GH_TOKEN, process.env.GH_TOKEN);
  assert.equal(calls[0].options.env.GITHUB_TOKEN, process.env.GITHUB_TOKEN);
  assert.equal(JSON.stringify(calls[0].args).includes('token'), false);
});

test('gh 子进程抛错时归为检查失败', async () => {
  const bin = tempDir('halyard-gh-');
  makeExecutable(bin, 'gh', '#!/bin/sh\nexit 0\n');
  const transport = createGhTransport({
    repo: REPO,
    pathEnv: bin,
    run: async () => {
      throw new Error('spawn EACCES');
    },
  });
  const result = await transport.fetchReleases();
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
});

/* ---------------- Release 规整 ---------------- */

test('规整 Release 字段', () => {
  const item = normalizeRelease(release());
  assert.equal(item.version, '0.1.1');
  assert.equal(item.tag, 'v0.1.1');
  assert.equal(item.name, 'Halyard v0.1.1');
  assert.equal(item.notes, '更新说明');
  assert.equal(item.publishedAt, '2026-12-10T15:28:48Z');
  assert.equal(item.url, 'https://github.com/haojiesongedu-lgtm/halyard/releases/tag/v0.1.1');
  assert.equal(item.assets.length, 1);
  assert.equal(item.assets[0].name, 'Halyard-0.1.1-mac-arm64.zip');
});

test('标签不是版本号的 Release 被跳过', () => {
  assert.equal(normalizeRelease(release({ tag_name: 'nightly' })), null);
  assert.equal(normalizeRelease(null), null);
  assert.equal(normalizeRelease({}), null);
});

test('取版本号最高的正式版，跳过草稿和预发布', () => {
  const latest = pickLatestRelease([
    release({ tag_name: 'v0.1.9' }),
    release({ tag_name: 'v0.1.10' }),
    release({ tag_name: 'v0.2.0', draft: true }),
    release({ tag_name: 'v0.3.0-beta.1', prerelease: true }),
    release({ tag_name: 'nightly' }),
  ]);
  assert.equal(latest.version, '0.1.10');
});

test('只有草稿或预发布时视为没有可用版本', () => {
  assert.equal(pickLatestRelease([release({ draft: true }), release({ prerelease: true })]), null);
  assert.equal(pickLatestRelease([]), null);
  assert.equal(pickLatestRelease(undefined), null);
});

/* ---------------- 注入的模拟传输 ---------------- */

test('模拟传输每次都重新读 fixture，并把调用记进日志', async () => {
  const dir = tempDir('halyard-fixture-');
  const fixture = path.join(dir, 'fixture.json');
  const log = path.join(dir, 'calls.log');
  fs.writeFileSync(fixture, JSON.stringify({ releases: [release({ tag_name: 'v0.2.0' })] }));

  const transport = createFixtureTransport({ fixtureFile: fixture, logFile: log });
  const first = await transport.fetchReleases();
  assert.equal(first.ok, true);
  assert.equal(first.releases[0].tag_name, 'v0.2.0');

  fs.writeFileSync(fixture, JSON.stringify({ releases: [] }));
  const second = await transport.fetchReleases();
  assert.equal(second.releases.length, 0);

  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(JSON.parse(lines[0]).fixture, 'fixture.json');
});

test('模拟传输的 gh 结果走同一套失败分类', async () => {
  const dir = tempDir('halyard-fixture-');
  const fixture = path.join(dir, 'fixture.json');
  fs.writeFileSync(
    fixture,
    JSON.stringify({ kind: 'gh', code: 1, stdout: response(404, { message: 'Not Found' }), stderr: 'gh: Not Found (HTTP 404)' })
  );
  const transport = createFixtureTransport({ fixtureFile: fixture });
  const result = await transport.fetchReleases();
  assert.equal(result.ok, false);
  assert.equal(result.status, 'no-access');
});
