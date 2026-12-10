'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { probeSignature, parseCodesignDisplay } = require('../../src/main/signature');

const ADHOC_DISPLAY = [
  'Executable=/tmp/Halyard.app/Contents/MacOS/Halyard',
  'Identifier=Electron',
  'Format=app bundle with Mach-O thin (arm64)',
  'CodeDirectory v=20400 size=392 flags=0x20002(adhoc,linker-signed) hashes=9+0 location=embedded',
  'Signature=adhoc',
  'Info.plist=not bound',
].join('\n');

const DEVELOPER_ID_DISPLAY = [
  'Executable=/tmp/Halyard.app/Contents/MacOS/Halyard',
  'Identifier=com.example.halyard',
  'Format=app bundle with Mach-O thin (arm64)',
  'CodeDirectory v=20400 size=392 flags=0x0(none) hashes=9+0 location=embedded',
  'Authority=Developer ID Application: Example Corp (ABCDE12345)',
  'Authority=Developer ID Certification Authority',
  'Authority=Apple Root CA',
  'TeamIdentifier=ABCDE12345',
].join('\n');

const APPLE_SYSTEM_DISPLAY = [
  'Identifier=com.apple.calculator',
  'CodeDirectory v=20400 size=3661 flags=0x0(none) hashes=104+7 location=embedded',
  'Authority=macOS Software Signing',
  'TeamIdentifier=not set',
].join('\n');

const APPLE_DEVELOPMENT_DISPLAY = [
  'Executable=/tmp/Halyard.app/Contents/MacOS/Halyard',
  'Identifier=com.example.halyard',
  'Format=app bundle with Mach-O thin (arm64)',
  'CodeDirectory v=20400 size=392 flags=0x0(none) hashes=9+0 location=embedded',
  'Authority=Apple Development: Someone (ABCDE12345)',
  'Authority=Apple Worldwide Developer Relations Certification Authority',
  'Authority=Apple Root CA',
  'TeamIdentifier=ABCDE12345',
].join('\n');

function fakeRun(script) {
  const calls = [];
  const run = async (command, args, options) => {
    calls.push({ command, args, options });
    const step = script[calls.length - 1];
    if (!step) throw new Error(`没有为第 ${calls.length} 次调用准备结果`);
    if (step.throw) throw new Error(step.throw);
    return { code: step.code || 0, stdout: step.stdout || '', stderr: step.stderr || '' };
  };
  return { run, calls };
}

test('解析 ad-hoc 签名', () => {
  const info = parseCodesignDisplay(ADHOC_DISPLAY);
  assert.equal(info.adHoc, true);
  assert.equal(info.teamId, '');
  assert.equal(info.developerId, false);
});

test('解析 Developer ID 签名', () => {
  const info = parseCodesignDisplay(DEVELOPER_ID_DISPLAY);
  assert.equal(info.adHoc, false);
  assert.equal(info.teamId, 'ABCDE12345');
  assert.equal(info.developerId, true);
});

test('TeamIdentifier=not set 不算团队标识', () => {
  const info = parseCodesignDisplay(APPLE_SYSTEM_DISPLAY);
  assert.equal(info.adHoc, false);
  assert.equal(info.teamId, '');
});

test('从源码运行时不做任何探测', async () => {
  const { run, calls } = fakeRun([]);
  const result = await probeSignature({ packaged: false, appPath: '/tmp/Halyard.app', run });
  assert.equal(result.signed, false);
  assert.equal(result.reason, 'not-packaged');
  assert.equal(calls.length, 0);
});

test('非 macOS 平台不做任何探测', async () => {
  const { run, calls } = fakeRun([]);
  const result = await probeSignature({ platform: 'linux', appPath: '/tmp/Halyard.app', run });
  assert.equal(result.signed, false);
  assert.equal(result.reason, 'not-darwin');
  assert.equal(calls.length, 0);
});

test('没有应用包路径时不算已签名', async () => {
  const { run, calls } = fakeRun([]);
  const result = await probeSignature({ appPath: '', run });
  assert.equal(result.signed, false);
  assert.equal(result.reason, 'no-app-path');
  assert.equal(calls.length, 0);
});

test('codesign 校验不通过时不算已签名', async () => {
  const { run, calls } = fakeRun([
    { code: 1, stderr: 'Halyard.app: code has no resources but signature indicates they must be present' },
  ]);
  const result = await probeSignature({ appPath: '/tmp/Halyard.app', run });
  assert.equal(result.signed, false);
  assert.equal(result.reason, 'verify-failed');
  assert.match(result.detail, /signature indicates/);
  assert.deepEqual(calls[0].args, ['--verify', '--deep', '--strict', '/tmp/Halyard.app']);
  assert.equal(calls.length, 1, '校验失败后不应该再读签名信息');
});

test('ad-hoc 签名不算已签名', async () => {
  const { run } = fakeRun([{ code: 0 }, { code: 0, stderr: ADHOC_DISPLAY }]);
  const result = await probeSignature({ appPath: '/tmp/Halyard.app', run });
  assert.equal(result.signed, false);
  assert.equal(result.adHoc, true);
  assert.equal(result.reason, 'ad-hoc');
});

test('没有团队标识的签名不算已签名', async () => {
  const { run } = fakeRun([{ code: 0 }, { code: 0, stderr: APPLE_SYSTEM_DISPLAY }]);
  const result = await probeSignature({ appPath: '/tmp/Halyard.app', run });
  assert.equal(result.signed, false);
  assert.equal(result.reason, 'no-team');
});

test('Apple Development 签名不算已签名', async () => {
  const { run } = fakeRun([{ code: 0 }, { code: 0, stderr: APPLE_DEVELOPMENT_DISPLAY }]);
  const result = await probeSignature({ appPath: '/tmp/Halyard.app', run });
  assert.equal(result.signed, false);
  assert.equal(result.developerId, false);
  assert.equal(result.teamId, 'ABCDE12345');
  assert.equal(result.reason, 'no-developer-id');
});

test('校验通过、非 ad-hoc、带团队标识且是 Developer ID 时才算已签名', async () => {
  const { run, calls } = fakeRun([{ code: 0 }, { code: 0, stderr: DEVELOPER_ID_DISPLAY }]);
  const result = await probeSignature({ appPath: '/tmp/Halyard.app', run });
  assert.equal(result.signed, true);
  assert.equal(result.reason, 'ok');
  assert.equal(result.adHoc, false);
  assert.equal(result.teamId, 'ABCDE12345');
  assert.equal(result.developerId, true);
  assert.deepEqual(calls[1].args, ['-dv', '--verbose=4', '/tmp/Halyard.app']);
});

test('读不到签名信息时按探测失败处理', async () => {
  const { run } = fakeRun([{ code: 0 }, { code: 1, stderr: 'codesign: something went wrong' }]);
  const result = await probeSignature({ appPath: '/tmp/Halyard.app', run });
  assert.equal(result.signed, false);
  assert.equal(result.reason, 'probe-failed');
});

test('探测命令抛错时按探测失败处理', async () => {
  const { run } = fakeRun([{ throw: 'codesign 不存在' }]);
  const result = await probeSignature({ appPath: '/tmp/Halyard.app', run });
  assert.equal(result.signed, false);
  assert.equal(result.reason, 'probe-failed');
  assert.match(result.detail, /codesign 不存在/);
});
