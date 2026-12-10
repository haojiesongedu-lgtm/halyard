'use strict';

// 签名探测：只有「codesign 校验通过、不是 ad-hoc、带团队标识、且签名链里有
// Developer ID Application」的 macOS 应用，才允许走 Electron 受信任的更新机制。
// 探测结果可以整体注入，方便测试。

const { execFile } = require('node:child_process');

const CODESIGN = '/usr/bin/codesign';

/** 解析 `codesign -dv --verbose=4` 的输出（写在 stderr 上）。 */
function parseCodesignDisplay(text) {
  const source = String(text || '');
  const flags = /flags=0x[0-9a-fA-F]+\(([^)]*)\)/.exec(source);
  const team = /^TeamIdentifier=(.*)$/m.exec(source);
  const signature = /^Signature=(.*)$/m.exec(source);
  const authorities = [];
  for (const match of source.matchAll(/^Authority=(.*)$/gm)) authorities.push(match[1].trim());
  const adHoc = Boolean(
    (signature && /adhoc/i.test(signature[1])) || (flags && /adhoc/i.test(flags[1]))
  );
  const teamId = team ? team[1].trim() : '';
  return {
    adHoc,
    teamId: teamId === 'not set' ? '' : teamId,
    authorities,
    developerId: authorities.some((item) => /Developer ID Application/i.test(item)),
  };
}

function defaultRun(command, args, options) {
  return new Promise((resolve) => {
    execFile(command, args, Object.assign({ timeout: 20000, maxBuffer: 1024 * 1024 }, options || {}), (error, stdout, stderr) => {
      resolve({
        code: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: error || null,
      });
    });
  });
}

function firstLine(text) {
  return String(text || '')
    .split('\n')
    .map((item) => item.trim())
    .filter(Boolean)[0] || '';
}

/**
 * @param {{appPath?: string, packaged?: boolean, platform?: string, run?: Function}} options
 * @returns {Promise<{signed: boolean, adHoc: boolean, teamId: string, developerId: boolean, reason: string, detail: string}>}
 */
async function probeSignature(options) {
  const opts = options || {};
  const platform = opts.platform || process.platform;
  const run = opts.run || defaultRun;
  const base = { signed: false, adHoc: false, teamId: '', developerId: false };

  if (opts.packaged === false) {
    return Object.assign(base, { reason: 'not-packaged', detail: '当前是从源码运行，没有可校验的应用包。' });
  }
  if (platform !== 'darwin') {
    return Object.assign(base, { reason: 'not-darwin', detail: '只有 macOS 应用才做签名校验。' });
  }
  if (!opts.appPath) {
    return Object.assign(base, { reason: 'no-app-path', detail: '没有拿到应用包路径。' });
  }

  let verified;
  try {
    verified = await run(CODESIGN, ['--verify', '--deep', '--strict', opts.appPath], {});
  } catch (err) {
    return Object.assign(base, { reason: 'probe-failed', detail: err && err.message ? err.message : String(err) });
  }
  if (!verified || verified.code !== 0) {
    return Object.assign(base, {
      reason: 'verify-failed',
      detail: firstLine((verified && verified.stderr) || (verified && verified.error && verified.error.message)) || 'codesign 校验没有通过。',
    });
  }

  let displayed;
  try {
    displayed = await run(CODESIGN, ['-dv', '--verbose=4', opts.appPath], {});
  } catch (err) {
    return Object.assign(base, { reason: 'probe-failed', detail: err && err.message ? err.message : String(err) });
  }
  if (!displayed || displayed.code !== 0) {
    return Object.assign(base, {
      reason: 'probe-failed',
      detail: firstLine((displayed && displayed.stderr) || '读不到签名信息。'),
    });
  }

  const info = parseCodesignDisplay(`${displayed.stdout || ''}\n${displayed.stderr || ''}`);
  const result = Object.assign(base, {
    adHoc: info.adHoc,
    teamId: info.teamId,
    developerId: info.developerId,
  });
  if (info.adHoc) {
    return Object.assign(result, { reason: 'ad-hoc', detail: '应用是 ad-hoc 签名，不能自动安装更新。' });
  }
  if (!info.teamId) {
    return Object.assign(result, { reason: 'no-team', detail: '签名里没有团队标识，不能自动安装更新。' });
  }
  if (!info.developerId) {
    return Object.assign(result, {
      reason: 'no-developer-id',
      detail: '签名链里没有 Developer ID Application，不能自动安装更新。',
    });
  }
  return Object.assign(result, { signed: true, reason: 'ok', detail: '' });
}

module.exports = { probeSignature, parseCodesignDisplay, defaultRun };
