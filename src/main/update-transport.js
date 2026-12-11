'use strict';

// 更新检查的传输层：匿名 HTTPS 读取公开 GitHub 仓库的 Release 元数据。
// 不依赖 gh、不读任何 token、绝不发送 Authorization；主机和路径只来自内置常量。
// 测试时整体换成注入的传输（见 createFixtureTransport），不联网。

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { parseVersion, compareVersions } = require('./version');

const API_HOST = 'api.github.com';
const MAX_RELEASES = 30;
const IDLE_TIMEOUT_MS = 10000;
const TOTAL_TIMEOUT_MS = 15000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const GITHUB_API_VERSION = '2022-11-28';
// owner/repo 只允许出现在 GitHub 名称里的字符，路径绝不可能被拼出别的主机或目录。
const SAFE_SEGMENT = /^[A-Za-z0-9._-]+$/;

const MESSAGES = {
  'no-access': {
    message: '没有访问这个仓库的权限，无法检查更新。',
    detail: '仓库不存在，或者已经不是公开仓库。',
  },
  'rate-limited': {
    message: '匿名更新的额度用完了，暂时无法检查更新。',
    detail: 'GitHub 匿名接口按 IP 每小时 60 次。',
  },
  failed: {
    message: '检查更新失败。',
    detail: '请检查网络后重试。',
  },
};

function firstLine(text) {
  return String(text || '')
    .split('\n')
    .map((item) => item.trim())
    .filter(Boolean)[0] || '';
}

function truncate(text, max) {
  const value = String(text || '');
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function failed(detail) {
  return { ok: false, status: 'failed', message: MESSAGES.failed.message, detail: detail || MESSAGES.failed.detail };
}

function headerValue(headers, name) {
  if (!headers) return undefined;
  const target = String(name).toLowerCase();
  for (const key of Object.keys(headers)) {
    if (String(key).toLowerCase() === target) return headers[key];
  }
  return undefined;
}

/** 只接受内置常量形式的仓库信息；拼不出合法地址时返回 null。 */
function releasesUrl(repo) {
  const owner = repo && typeof repo.owner === 'string' ? repo.owner : '';
  const name = repo && typeof repo.repo === 'string' ? repo.repo : '';
  if (!SAFE_SEGMENT.test(owner) || !SAFE_SEGMENT.test(name)) return null;
  return new URL(`https://${API_HOST}/repos/${owner}/${name}/releases?per_page=${MAX_RELEASES}`);
}

/** 匿名请求的固定方法与请求头：没有任何凭据字段。 */
function requestOptions(url, version) {
  return {
    url,
    method: 'GET',
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': `Halyard/${version || '0.0.0'}`,
    },
  };
}

function isRateLimited(headers, body) {
  const remaining = headerValue(headers, 'x-ratelimit-remaining');
  if (remaining !== undefined && Number(remaining) === 0) return true;
  return /rate limit/i.test(String(body || ''));
}

function rateLimitDetail(headers) {
  const base = MESSAGES['rate-limited'].detail;
  const reset = Number(headerValue(headers, 'x-ratelimit-reset'));
  if (!Number.isFinite(reset) || reset <= 0) return `${base}请稍后重试。`;
  const at = new Date(reset * 1000);
  if (Number.isNaN(at.getTime())) return `${base}请稍后重试。`;
  const pad = (num) => String(num).padStart(2, '0');
  return `${base}请在 ${pad(at.getHours())}:${pad(at.getMinutes())} 之后重试。`;
}

/** 把一次 HTTP 响应解释成「有 Release 列表」或「某种失败」。 */
function interpretResponse(response) {
  const status = Number(response && response.status) || 0;
  const headers = (response && response.headers) || {};
  const body = typeof (response && response.body) === 'string' ? response.body : '';

  if (status === 200) {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch (err) {
      return failed(`GitHub 返回的内容不是合法的 JSON：${truncate(firstLine(body), 120)}`);
    }
    if (!Array.isArray(parsed)) return failed('GitHub 返回的 Release 列表格式不对。');
    return { ok: true, releases: parsed };
  }
  if (status === 404) {
    return { ok: false, status: 'no-access', message: MESSAGES['no-access'].message, detail: MESSAGES['no-access'].detail };
  }
  if ((status === 403 || status === 429) && isRateLimited(headers, body)) {
    return { ok: false, status: 'rate-limited', message: MESSAGES['rate-limited'].message, detail: rateLimitDetail(headers) };
  }
  if (status >= 300 && status < 400) {
    return failed(`GitHub 返回了重定向（HTTP ${status}），不跟随重定向，已按失败处理。`);
  }
  return failed(`GitHub 返回 HTTP ${status}。`);
}

/** 把请求阶段的错误（超时、超限、网络）解释成失败结果。 */
function interpretError(err) {
  const code = err && err.code;
  const message = err && err.message ? err.message : String(err);
  if (code === 'ERR_REQUEST_TIMEOUT') {
    return failed(`请求 GitHub 超时（${err.reason === 'total' ? '总时间' : '空闲'}超时），请检查网络后重试。`);
  }
  if (code === 'ERR_BODY_TOO_LARGE') {
    return failed(`GitHub 返回的响应体超过上限，已中止：${truncate(message, 120)}`);
  }
  return failed(truncate(message, 200) || '网络错误。');
}

function timeoutError(reason) {
  const err = new Error('请求超时');
  err.code = 'ERR_REQUEST_TIMEOUT';
  err.reason = reason;
  return err;
}

/** 真实的匿名 HTTPS 请求：不跟随重定向，空闲和总超时都会中止请求，响应体有上限。 */
function defaultRequest(options) {
  const impl = options.httpsImpl || https;
  const { url, method, headers, idleTimeoutMs, totalTimeoutMs, maxBodyBytes } = options;

  return new Promise((resolve, reject) => {
    let settled = false;
    let totalTimer = null;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (totalTimer) clearTimeout(totalTimer);
      if (err) reject(err);
      else resolve(value);
    };

    const request = impl.request(url, { method, headers }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBodyBytes) {
          const err = new Error(`响应体超过 ${maxBodyBytes} 字节`);
          err.code = 'ERR_BODY_TOO_LARGE';
          request.destroy();
          if (typeof res.destroy === 'function') res.destroy();
          finish(err);
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        finish(null, { status: res.statusCode, headers: res.headers || {}, body: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', (err) => finish(err));
    });

    request.setTimeout(idleTimeoutMs, () => {
      request.destroy();
      finish(timeoutError('idle'));
    });
    totalTimer = setTimeout(() => {
      request.destroy();
      finish(timeoutError('total'));
    }, totalTimeoutMs);
    if (typeof totalTimer.unref === 'function') totalTimer.unref();

    request.on('error', (err) => finish(err));
    request.end();
  });
}

/**
 * 匿名读取公开仓库的 Release 列表。
 * @param {{repo: {owner: string, repo: string}, version?: string, request?: Function, httpsImpl?: object,
 *          idleTimeoutMs?: number, totalTimeoutMs?: number, maxBodyBytes?: number}} options
 */
function createAnonymousTransport(options) {
  const opts = options || {};
  const request = opts.request || defaultRequest;
  const idleTimeoutMs = opts.idleTimeoutMs || IDLE_TIMEOUT_MS;
  const totalTimeoutMs = opts.totalTimeoutMs || TOTAL_TIMEOUT_MS;
  const maxBodyBytes = opts.maxBodyBytes || MAX_BODY_BYTES;

  return {
    kind: 'https',
    async fetchReleases() {
      const url = releasesUrl(opts.repo);
      if (!url) return failed('仓库信息不合法，已取消检查。');

      let response;
      try {
        response = await request(
          Object.assign(requestOptions(url, opts.version), {
            idleTimeoutMs,
            totalTimeoutMs,
            maxBodyBytes,
            httpsImpl: opts.httpsImpl,
          })
        );
      } catch (err) {
        return interpretError(err);
      }
      return interpretResponse(response);
    },
  };
}

/** 把 GitHub Release 的原始 JSON 规整成界面需要的字段；标签不是版本号时返回 null。 */
function normalizeRelease(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tag = String(raw.tag_name || '').trim();
  const parsed = parseVersion(tag);
  if (!parsed) return null;
  const assets = (Array.isArray(raw.assets) ? raw.assets : [])
    .map((asset) => ({
      name: String((asset && asset.name) || ''),
      url: String((asset && asset.browser_download_url) || ''),
      size: Number((asset && asset.size) || 0) || 0,
    }))
    .filter((asset) => asset.name && asset.url);
  return {
    version: parsed.text,
    tag,
    name: String(raw.name || '').trim(),
    notes: String(raw.body || ''),
    publishedAt: String(raw.published_at || ''),
    url: String(raw.html_url || ''),
    draft: raw.draft === true,
    prerelease: raw.prerelease === true,
    assets,
  };
}

/** 取版本号最高的正式版（跳过草稿和预发布）。没有可用版本时返回 null。 */
function pickLatestRelease(rawReleases) {
  const usable = (Array.isArray(rawReleases) ? rawReleases : [])
    .map(normalizeRelease)
    .filter((release) => release && !release.draft && !release.prerelease);
  if (!usable.length) return null;
  usable.sort((a, b) => compareVersions(b.version, a.version) || 0);
  return usable[0];
}

/**
 * 端到端用的模拟传输：每次检查都重新读 fixture 文件，并把调用记到日志里。
 * 只在 HALYARD_E2E=1 时才会被主进程采用。
 * fixture 形态：{ releases: [...] }、{ kind: 'http', status, headers, body }、
 * { kind: 'error', code, reason, message }。
 */
function createFixtureTransport(options) {
  const opts = options || {};
  const readFile = opts.readFile || ((file) => fs.readFileSync(file, 'utf8'));
  const appendFile = opts.appendFile || ((file, text) => fs.appendFileSync(file, text));

  return {
    kind: 'fixture',
    async fetchReleases() {
      const raw = JSON.parse(readFile(opts.fixtureFile));
      if (opts.logFile) {
        appendFile(opts.logFile, `${JSON.stringify({ at: Date.now(), fixture: path.basename(opts.fixtureFile) })}\n`);
      }
      if (raw && raw.kind === 'http') {
        const body =
          raw.body === undefined ? '' : typeof raw.body === 'string' ? raw.body : JSON.stringify(raw.body);
        return interpretResponse({ status: raw.status, headers: raw.headers || {}, body });
      }
      if (raw && raw.kind === 'error') {
        const err = new Error(raw.message || '模拟的请求错误');
        err.code = raw.code;
        err.reason = raw.reason;
        return interpretError(err);
      }
      return { ok: true, releases: (raw && raw.releases) || [] };
    },
  };
}

module.exports = {
  createAnonymousTransport,
  createFixtureTransport,
  defaultRequest,
  interpretResponse,
  interpretError,
  normalizeRelease,
  pickLatestRelease,
  MESSAGES,
};
