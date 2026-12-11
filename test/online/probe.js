'use strict';

// 匿名真实探测：真的向公开仓库发匿名请求，确认「检查更新」和「下载入口」在没有任何凭据时可用。
// 不使用 gh，不读取也不发送任何 token。单独运行：npm run test:online（不属于默认 npm test）。

const assert = require('node:assert/strict');
const https = require('node:https');
const {
  createAnonymousTransport,
  defaultRequest,
  pickLatestRelease,
} = require('../../src/main/update-transport');
const pkg = require('../../package.json');

const REPO = { owner: 'haojiesongedu-lgtm', repo: 'halyard' };
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 64 * 1024;

function log(line) {
  process.stdout.write(`${line}\n`);
}

/** 只取状态码和响应头（资产可能很大，不下载正文）。 */
function requestOnce(url, options) {
  const opts = options || {};
  return new Promise((resolve, reject) => {
    const request = https.request(url, { method: opts.method || 'GET', headers: opts.headers || {} }, (res) => {
      res.on('error', () => {});
      if (!opts.readBody) {
        res.destroy();
        resolve({ status: res.statusCode, headers: res.headers || {}, body: '' });
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers || {}, body: Buffer.concat(chunks).toString('utf8') }));
    });
    request.setTimeout(20000, () => {
      request.destroy();
      reject(new Error(`请求超时：${url}`));
    });
    request.on('error', reject);
    request.end();
  });
}

/** 资产地址会重定向到 CDN；这里跟着重定向走，只为了确认匿名可取。 */
async function fetchFollowing(url, options) {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await requestOnce(current, options);
    const location = response.headers.location;
    if (response.status >= 300 && response.status < 400 && location) {
      current = new URL(location, current).href;
      continue;
    }
    return Object.assign(response, { finalUrl: current, hops: hop });
  }
  throw new Error(`重定向次数过多：${url}`);
}

function rateLimitLine(headers) {
  const pick = (name) => headers[name.toLowerCase()];
  const limit = pick('x-ratelimit-limit');
  const remaining = pick('x-ratelimit-remaining');
  const reset = Number(pick('x-ratelimit-reset'));
  const resetText = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000).toLocaleString() : '（没有）';
  return `x-ratelimit-limit: ${limit}，x-ratelimit-remaining: ${remaining}，x-ratelimit-reset: ${pick('x-ratelimit-reset')}（本地时间 ${resetText}）`;
}

async function main() {
  let captured = null;
  const transport = createAnonymousTransport({
    repo: REPO,
    version: pkg.version,
    request: async (options) => {
      captured = { options, response: await defaultRequest(options) };
      return captured.response;
    },
  });

  log('== 1. 匿名请求 releases API ==');
  const result = await transport.fetchReleases();
  assert.ok(captured, '请求没有发出');
  log(`地址：${captured.options.url.href}`);
  log(`方法：${captured.options.method}`);
  log(`请求头：${JSON.stringify(captured.options.headers)}`);
  log(`HTTP 状态：${captured.response.status}`);
  log(`限流响应头：${rateLimitLine(captured.response.headers)}`);

  assert.equal(captured.response.status, 200, `releases API 返回 ${captured.response.status}`);
  assert.equal(result.ok, true, `检查失败：${result.status} ${result.detail || ''}`);
  const latest = pickLatestRelease(result.releases);
  assert.ok(latest, '没有解析出最新的正式版');
  log(`最新正式版：${latest.version}（标签 ${latest.tag}，发布于 ${latest.publishedAt}）`);

  log('\n== 2. zip 资产匿名可取 ==');
  const zip = latest.assets.find((asset) => /\.zip$/i.test(asset.name));
  assert.ok(zip, `最新版本里没有 zip 资产：${latest.assets.map((item) => item.name).join('、')}`);
  const zipResponse = await fetchFollowing(zip.url, { method: 'GET', headers: { Range: 'bytes=0-0' } });
  log(`资产：${zip.name}`);
  log(`地址：${zip.url}`);
  log(`HTTP 状态：${zipResponse.status}（重定向 ${zipResponse.hops} 次，最终 ${zipResponse.finalUrl.split('?')[0]}）`);
  assert.ok(zipResponse.status === 200 || zipResponse.status === 206, `zip 资产返回 ${zipResponse.status}`);

  log('\n== 3. latest-mac.yml 匿名可取 ==');
  const yml = latest.assets.find((asset) => asset.name === 'latest-mac.yml');
  assert.ok(yml, `最新版本里没有 latest-mac.yml：${latest.assets.map((item) => item.name).join('、')}`);
  const ymlResponse = await fetchFollowing(yml.url, { method: 'GET', readBody: true });
  log(`地址：${yml.url}`);
  log(`HTTP 状态：${ymlResponse.status}（重定向 ${ymlResponse.hops} 次）`);
  assert.equal(ymlResponse.status, 200, `latest-mac.yml 返回 ${ymlResponse.status}`);
  const versionLine = /^version:\s*(.+)$/m.exec(ymlResponse.body);
  log(`清单里的版本：${versionLine ? versionLine[1].trim() : '（没有解析出来）'}`);
  assert.ok(versionLine, 'latest-mac.yml 里没有 version 字段');
  assert.equal(versionLine[1].trim(), latest.version, 'latest-mac.yml 的版本和最新正式版不一致');

  log('\n匿名探测全部通过：没有使用 gh，也没有发送任何 token。');
}

main().catch((err) => {
  process.stderr.write(`匿名探测失败：${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
