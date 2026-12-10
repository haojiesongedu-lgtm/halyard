'use strict';

// 更新检查的传输层：默认用本机已有的 gh 登录读取私有仓库的 Release 元数据。
// 不读、不写、不记录任何凭据；gh 自己用用户已经登录的凭据。
// 测试时整体换成注入的传输（见 createFixtureTransport），不联网也不调用真实 gh。

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { findExecutable } = require('./agents');
const { parseVersion, compareVersions } = require('./version');

const DEFAULT_TIMEOUT_MS = 20000;
const MAX_RELEASES = 30;

const MESSAGES = {
  'no-gh': {
    message: '本机没有找到 gh 命令，无法检查更新。',
    detail: '更新检查只使用你已有的 gh 登录。安装 GitHub CLI 并执行 gh auth login 后重试。',
  },
  'not-authenticated': {
    message: 'gh 还没有登录，无法检查更新。',
    detail: '在终端里执行 gh auth login 登录后重试。',
  },
  'no-access': {
    message: '没有访问这个仓库的权限，无法检查更新。',
    detail: '确认 gh 登录的账号能读取这个私有仓库；无权限时 GitHub 会返回 404 或 403。',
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

/** 把 `gh api --include` 的输出拆成响应头和正文。 */
function splitResponse(stdout) {
  const text = String(stdout || '');
  const crlf = text.indexOf('\r\n\r\n');
  const lf = text.indexOf('\n\n');
  let index = -1;
  let skip = 2;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) {
    index = crlf;
    skip = 4;
  } else if (lf !== -1) {
    index = lf;
  }
  if (index === -1) return { headers: '', body: text };
  return { headers: text.slice(0, index), body: text.slice(index + skip) };
}

function httpStatus(headers) {
  const match = /^HTTP\/[\d.]+\s+(\d{3})\b/m.exec(String(headers || ''));
  return match ? Number(match[1]) : 0;
}

/**
 * 把一次 gh 调用的结果解释成「有 Release 列表」或「某种失败」。
 * @param {{code: number, stdout: string, stderr: string, error?: Error}} result
 */
function interpretGhResult(result) {
  const code = result && typeof result.code === 'number' ? result.code : 1;
  const stdout = (result && result.stdout) || '';
  const stderr = (result && result.stderr) || '';
  const { headers, body } = splitResponse(stdout);
  const status = httpStatus(headers);

  if (result && result.error && result.error.code === 'ENOENT') {
    return { ok: false, status: 'no-gh', ...MESSAGES['no-gh'] };
  }

  if (status === 200 || (status === 0 && code === 0)) {
    let parsed;
    try {
      parsed = JSON.parse(body || '[]');
    } catch (err) {
      return {
        ok: false,
        status: 'failed',
        message: MESSAGES.failed.message,
        detail: `gh 返回的内容不是合法的 JSON：${truncate(firstLine(body), 120)}`,
      };
    }
    if (!Array.isArray(parsed)) {
      return {
        ok: false,
        status: 'failed',
        message: MESSAGES.failed.message,
        detail: 'gh 返回的 Release 列表格式不对。',
      };
    }
    return { ok: true, releases: parsed };
  }

  const text = `${stderr}\n${stdout}`;
  if (status === 401 || (status === 0 && /not logged in|gh auth login|authentication required|GH_TOKEN|GITHUB_TOKEN/i.test(text))) {
    return { ok: false, status: 'not-authenticated', ...MESSAGES['not-authenticated'] };
  }
  if (status === 404 || status === 403 || /HTTP (404|403)\b/.test(text)) {
    return { ok: false, status: 'no-access', ...MESSAGES['no-access'] };
  }
  const timedOut = result && result.error && result.error.killed;
  return {
    ok: false,
    status: 'failed',
    message: MESSAGES.failed.message,
    detail: timedOut
      ? '调用 gh 超时了，请检查网络后重试。'
      : truncate(firstLine(stderr) || firstLine(stdout) || '未知错误', 200),
  };
}

function defaultRun(command, args, options) {
  return new Promise((resolve) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      resolve({
        code: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: error || null,
      });
    });
  });
}

/**
 * 用 gh CLI 读 Release 元数据。
 * @param {{repo: {owner: string, repo: string}, pathEnv?: string, timeoutMs?: number, run?: Function}} options
 */
function createGhTransport(options) {
  const opts = options || {};
  const repo = opts.repo;
  const run = opts.run || defaultRun;
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;

  return {
    kind: 'gh',
    async fetchReleases() {
      const gh = findExecutable('gh', opts.pathEnv);
      if (!gh) return { ok: false, status: 'no-gh', ...MESSAGES['no-gh'] };
      const endpoint = `repos/${repo.owner}/${repo.repo}/releases?per_page=${MAX_RELEASES}`;
      let result;
      try {
        result = await run(gh, ['api', '--include', endpoint], {
          timeout: timeoutMs,
          maxBuffer: 8 * 1024 * 1024,
          env: Object.assign({}, process.env, { GH_PROMPT_DISABLED: '1', GH_PAGER: '', NO_COLOR: '1' }),
        });
      } catch (err) {
        return {
          ok: false,
          status: 'failed',
          message: MESSAGES.failed.message,
          detail: truncate(err && err.message ? err.message : String(err), 200),
        };
      }
      return interpretGhResult(result);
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
      if (raw && raw.kind === 'gh') {
        return interpretGhResult({ code: raw.code, stdout: raw.stdout || '', stderr: raw.stderr || '' });
      }
      return { ok: true, releases: (raw && raw.releases) || [] };
    },
  };
}

module.exports = {
  createGhTransport,
  createFixtureTransport,
  interpretGhResult,
  normalizeRelease,
  pickLatestRelease,
  splitResponse,
  httpStatus,
  MESSAGES,
};
