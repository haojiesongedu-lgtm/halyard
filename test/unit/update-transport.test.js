'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const {
  createAnonymousTransport,
  createFixtureTransport,
  interpretResponse,
  normalizeRelease,
  pickLatestRelease,
} = require('../../src/main/update-transport');
const { tempDir, makeExecutable } = require('./helpers');

const REPO = { owner: 'haojiesongedu-lgtm', repo: 'halyard' };
const ENDPOINT = 'https://api.github.com/repos/haojiesongedu-lgtm/halyard/releases?per_page=30';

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

/** 记录请求参数的注入实现：只返回响应，不碰真实网络。 */
function recordingRequest(response) {
  const calls = [];
  const request = async (options) => {
    calls.push(options);
    if (response instanceof Error) throw response;
    return response;
  };
  return { request, calls };
}

/** 假的 node:https：能应答、挂起、报错，用来离线验证真实请求实现。 */
function fakeHttps(script) {
  const calls = [];
  let last = null;
  const impl = {
    request(url, options, callback) {
      const req = new EventEmitter();
      req.setTimeout = (ms, handler) => {
        req.idleMs = ms;
        req.idleHandler = handler;
      };
      req.destroy = () => {
        req.destroyed = true;
      };
      req.end = () => {
        calls.push({ url, options });
        script(req, callback);
      };
      last = req;
      return req;
    },
  };
  return { impl, calls, get lastRequest() { return last; } };
}

function respond(req, callback, status, headers, chunks) {
  const res = new EventEmitter();
  res.statusCode = status;
  res.headers = headers || {};
  res.destroy = () => {
    res.destroyed = true;
  };
  callback(res);
  for (const chunk of chunks) {
    if (req.destroyed || res.destroyed) return;
    res.emit('data', Buffer.from(chunk));
  }
  if (!req.destroyed && !res.destroyed) res.emit('end');
}

function transportWith(options) {
  const recorder = recordingRequest(options.response);
  const transport = createAnonymousTransport(
    Object.assign({ repo: REPO, version: '0.1.2', request: recorder.request }, options.overrides || {})
  );
  return { transport, calls: recorder.calls };
}

function pad(num) {
  return String(num).padStart(2, '0');
}

/* ---------------- 匿名请求的地址、方法、请求头 ---------------- */

test('匿名请求固定指向内置常量拼出的地址，方法是 GET', async () => {
  const { transport, calls } = transportWith({ response: { status: 200, headers: {}, body: '[]' } });
  const result = await transport.fetchReleases();
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.href, ENDPOINT);
  assert.equal(calls[0].url.host, 'api.github.com');
  assert.equal(calls[0].method, 'GET');
});

test('请求头只有 Accept、X-GitHub-Api-Version 和 User-Agent，没有任何凭据字段', async () => {
  const { transport, calls } = transportWith({ response: { status: 200, headers: {}, body: '[]' } });
  await transport.fetchReleases();
  const headers = calls[0].headers;
  assert.deepEqual(Object.keys(headers).sort(), ['Accept', 'User-Agent', 'X-GitHub-Api-Version']);
  assert.equal(headers.Accept, 'application/vnd.github+json');
  assert.equal(headers['X-GitHub-Api-Version'], '2022-11-28');
  assert.equal(headers['User-Agent'], 'Halyard/0.1.2');
  const text = JSON.stringify(headers).toLowerCase();
  assert.equal(text.includes('authorization'), false);
  assert.equal(text.includes('token'), false);
  assert.equal(text.includes('private'), false);
});

test('即使环境变量里有 GH_TOKEN / GITHUB_TOKEN 也不带 Authorization', async () => {
  process.env.GH_TOKEN = 'ghp_environmenttoken1234';
  process.env.GITHUB_TOKEN = 'gho_environmenttoken1234';
  try {
    const { transport, calls } = transportWith({ response: { status: 200, headers: {}, body: '[]' } });
    await transport.fetchReleases();
    const text = JSON.stringify(calls[0]).toLowerCase();
    assert.equal(text.includes('authorization'), false);
    assert.equal(text.includes('environmenttoken'), false);
  } finally {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
  }
});

test('PATH 上有 gh 也不会被调用，传输层也不引用子进程模块', async () => {
  const bin = tempDir('halyard-fakegh-');
  const marker = path.join(bin, 'gh-was-called');
  makeExecutable(bin, 'gh', `#!/bin/sh\necho called >> "${marker}"\nexit 0\n`);
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}:${savedPath}`;
  try {
    const { transport } = transportWith({ response: { status: 200, headers: {}, body: '[]' } });
    const result = await transport.fetchReleases();
    assert.equal(result.ok, true);
    const fake = fakeHttps((req, callback) => respond(req, callback, 200, {}, ['[]']));
    const real = createAnonymousTransport({ repo: REPO, version: '0.1.2', httpsImpl: fake.impl });
    assert.equal((await real.fetchReleases()).ok, true);
    assert.equal(fs.existsSync(marker), false, 'gh 不应该被调用');
  } finally {
    process.env.PATH = savedPath;
  }

  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'update-transport.js'), 'utf8');
  assert.equal(source.includes('child_process'), false);
  assert.equal(source.includes('execFile'), false);
  assert.equal(source.includes('GH_TOKEN'), false);
  assert.equal(source.includes('GITHUB_TOKEN'), false);
  assert.equal(/authorization\s*:/i.test(source), false, '源码里不能出现 Authorization 请求头');
});

test('仓库信息不合法时不发请求，直接失败', async () => {
  const recorder = recordingRequest({ status: 200, headers: {}, body: '[]' });
  const transport = createAnonymousTransport({ repo: { owner: '../../evil', repo: 'halyard' }, request: recorder.request });
  const result = await transport.fetchReleases();
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(recorder.calls.length, 0);
});

test('真实请求实现同样只发固定地址和固定请求头', async () => {
  const fake = fakeHttps((req, callback) => respond(req, callback, 200, { 'content-type': 'application/json' }, [JSON.stringify([release()])]));
  const transport = createAnonymousTransport({ repo: REPO, version: '0.1.2', httpsImpl: fake.impl });
  const result = await transport.fetchReleases();
  assert.equal(result.ok, true);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].url.href, ENDPOINT);
  assert.equal(fake.calls[0].options.method, 'GET');
  assert.deepEqual(Object.keys(fake.calls[0].options.headers).sort(), ['Accept', 'User-Agent', 'X-GitHub-Api-Version']);
});

/* ---------------- 成功与解析 ---------------- */

test('200 响应解析出 Release 列表', () => {
  const result = interpretResponse({ status: 200, headers: {}, body: JSON.stringify([release()]) });
  assert.equal(result.ok, true);
  assert.equal(result.releases.length, 1);
  assert.equal(result.releases[0].tag_name, 'v0.1.1');
});

test('空列表也是成功', () => {
  const result = interpretResponse({ status: 200, headers: {}, body: '[]' });
  assert.equal(result.ok, true);
  assert.deepEqual(result.releases, []);
});

test('返回内容不是 JSON 时归为检查失败', () => {
  const result = interpretResponse({ status: 200, headers: {}, body: '<html>nope</html>' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /JSON/);
});

test('JSON 不是数组时归为检查失败', () => {
  const result = interpretResponse({ status: 200, headers: {}, body: '{"message":"Not Found"}' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /格式不对/);
});

/* ---------------- 失败分类 ---------------- */

test('404 归为无访问权限，并说明仓库不存在或已不是公开的', () => {
  const result = interpretResponse({ status: 404, headers: {}, body: '{"message":"Not Found"}' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'no-access');
  assert.match(result.message, /没有访问这个仓库的权限/);
  assert.match(result.detail, /仓库不存在|公开/);
});

test('403 且额度用完时归为限流，并用 reset 时间写明几点后重试', () => {
  const reset = 1794486900;
  const at = new Date(reset * 1000);
  const result = interpretResponse({
    status: 403,
    headers: { 'x-ratelimit-limit': '60', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) },
    body: '{"message":"API rate limit exceeded"}',
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'rate-limited');
  assert.match(result.message, /额度用完/);
  assert.match(result.detail, new RegExp(`请在 ${pad(at.getHours())}:${pad(at.getMinutes())} 之后重试`));
});

test('正文提到 rate limit 时同样归为限流', () => {
  const result = interpretResponse({ status: 403, headers: {}, body: '{"message":"You have exceeded a secondary rate limit"}' });
  assert.equal(result.status, 'rate-limited');
  assert.match(result.detail, /稍后重试/);
});

test('429 归为限流', () => {
  const result = interpretResponse({
    status: 429,
    headers: { 'X-RateLimit-Remaining': '0' },
    body: '',
  });
  assert.equal(result.status, 'rate-limited');
});

test('其它 403 归为检查失败并带上 HTTP 状态码', () => {
  const result = interpretResponse({ status: 403, headers: { 'x-ratelimit-remaining': '42' }, body: '{"message":"Forbidden"}' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /HTTP 403/);
});

test('500 归为检查失败并带上 HTTP 状态码', () => {
  const result = interpretResponse({ status: 500, headers: {}, body: 'oops' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /HTTP 500/);
});

test('3xx 不跟随重定向，按失败处理', () => {
  const result = interpretResponse({ status: 302, headers: { location: 'https://example.com/' }, body: '' });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /重定向/);
});

/* ---------------- 请求阶段：超时、大小上限、网络错误 ---------------- */

test('空闲超时会中止请求并归为失败，细节里写明超时', async () => {
  const fake = fakeHttps(() => {});
  const transport = createAnonymousTransport({ repo: REPO, version: '0.1.2', httpsImpl: fake.impl, idleTimeoutMs: 10 });
  const pending = transport.fetchReleases();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof fake.lastRequest.idleHandler, 'function');
  fake.lastRequest.idleHandler();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /超时/);
  assert.equal(fake.lastRequest.destroyed, true, '超时必须中止请求');
});

test('总超时会中止请求并归为失败，细节里写明超时', async () => {
  const fake = fakeHttps(() => {});
  const transport = createAnonymousTransport({
    repo: REPO,
    version: '0.1.2',
    httpsImpl: fake.impl,
    idleTimeoutMs: 10000,
    totalTimeoutMs: 20,
  });
  const result = await transport.fetchReleases();
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /超时/);
});

test('响应体超过上限时中止请求并归为失败', async () => {
  const fake = fakeHttps((req, callback) => respond(req, callback, 200, {}, ['1234567890', 'abcdefghij']));
  const transport = createAnonymousTransport({
    repo: REPO,
    version: '0.1.2',
    httpsImpl: fake.impl,
    maxBodyBytes: 12,
  });
  const result = await transport.fetchReleases();
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /超过上限/);
});

test('DNS 或连接错误归为检查失败并带上原因', async () => {
  const { transport } = transportWith({
    response: Object.assign(new Error('getaddrinfo ENOTFOUND api.github.com'), { code: 'ENOTFOUND' }),
  });
  const result = await transport.fetchReleases();
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /no such host|ENOTFOUND/);
});

test('请求阶段抛出的网络错误走同一套失败分类', async () => {
  const fake = fakeHttps((req) => {
    req.emit('error', Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
  });
  const transport = createAnonymousTransport({ repo: REPO, version: '0.1.2', httpsImpl: fake.impl });
  const result = await transport.fetchReleases();
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /socket hang up/);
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

test('模拟传输能表达 HTTP 失败形态（404、403 限流、500）', async () => {
  const dir = tempDir('halyard-fixture-');
  const fixture = path.join(dir, 'fixture.json');
  const transport = createFixtureTransport({ fixtureFile: fixture });

  fs.writeFileSync(fixture, JSON.stringify({ kind: 'http', status: 404, body: { message: 'Not Found' } }));
  assert.equal((await transport.fetchReleases()).status, 'no-access');

  fs.writeFileSync(
    fixture,
    JSON.stringify({ kind: 'http', status: 403, headers: { 'x-ratelimit-remaining': '0' }, body: 'rate limit' })
  );
  assert.equal((await transport.fetchReleases()).status, 'rate-limited');

  fs.writeFileSync(fixture, JSON.stringify({ kind: 'http', status: 500, body: 'oops' }));
  assert.equal((await transport.fetchReleases()).status, 'failed');
});

test('模拟传输能表达超时和网络错误', async () => {
  const dir = tempDir('halyard-fixture-');
  const fixture = path.join(dir, 'fixture.json');
  const transport = createFixtureTransport({ fixtureFile: fixture });

  fs.writeFileSync(fixture, JSON.stringify({ kind: 'error', code: 'ERR_REQUEST_TIMEOUT', reason: 'total', message: '请求超时' }));
  const timeout = await transport.fetchReleases();
  assert.equal(timeout.status, 'failed');
  assert.match(timeout.detail, /超时/);

  fs.writeFileSync(fixture, JSON.stringify({ kind: 'error', code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND api.github.com' }));
  const network = await transport.fetchReleases();
  assert.equal(network.status, 'failed');
  assert.match(network.detail, /ENOTFOUND/);
});
