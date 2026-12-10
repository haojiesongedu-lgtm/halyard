'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isSafeGithubUrl, pickDownloadUrl } = require('../../src/main/update-url');

test('只接受 github.com 上的 https 链接', () => {
  assert.equal(isSafeGithubUrl('https://github.com/haojiesongedu-lgtm/halyard/releases/tag/v0.1.1'), true);
  assert.equal(isSafeGithubUrl('https://www.github.com/haojiesongedu-lgtm/halyard/releases'), true);
  assert.equal(isSafeGithubUrl('https://GitHub.com/haojiesongedu-lgtm/halyard'), true);
});

test('非 https 或不在 github.com 上的链接一律拒绝', () => {
  assert.equal(isSafeGithubUrl('http://github.com/haojiesongedu-lgtm/halyard'), false);
  assert.equal(isSafeGithubUrl('https://evil.com/haojiesongedu-lgtm/halyard'), false);
  assert.equal(isSafeGithubUrl('https://github.com.evil.com/x'), false);
  assert.equal(isSafeGithubUrl('https://objects.githubusercontent.com/x'), false);
  assert.equal(isSafeGithubUrl('file:///Applications/Halyard.app'), false);
  assert.equal(isSafeGithubUrl('javascript:alert(1)'), false);
  assert.equal(isSafeGithubUrl(''), false);
  assert.equal(isSafeGithubUrl(null), false);
  assert.equal(isSafeGithubUrl('不是链接'), false);
});

const LATEST = {
  url: 'https://github.com/haojiesongedu-lgtm/halyard/releases/tag/v0.1.1',
  assets: [
    { name: 'Halyard-0.1.1-mac-x64.zip', url: 'https://github.com/a/b/releases/download/v0.1.1/x64.zip' },
    { name: 'Halyard-0.1.1-mac-arm64.zip', url: 'https://github.com/a/b/releases/download/v0.1.1/arm64.zip' },
    { name: 'notes.txt', url: 'https://github.com/a/b/releases/download/v0.1.1/notes.txt' },
  ],
};

test('默认打开 Release 页面', () => {
  assert.equal(pickDownloadUrl(LATEST, 'release'), LATEST.url);
  assert.equal(pickDownloadUrl(LATEST, undefined), LATEST.url);
});

test('指定资产时优先选本机架构的 macOS zip', () => {
  assert.equal(pickDownloadUrl(LATEST, 'asset', 'arm64'), 'https://github.com/a/b/releases/download/v0.1.1/arm64.zip');
  assert.equal(pickDownloadUrl(LATEST, 'asset', 'x64'), 'https://github.com/a/b/releases/download/v0.1.1/x64.zip');
});

test('没有本机架构的资产时退回任意 macOS zip', () => {
  assert.equal(
    pickDownloadUrl({ url: LATEST.url, assets: [{ name: 'Halyard-mac.zip', url: 'https://github.com/a/b/mac.zip' }] }, 'asset', 'arm64'),
    'https://github.com/a/b/mac.zip'
  );
});

test('没有资产时返回空地址', () => {
  assert.equal(pickDownloadUrl({ url: LATEST.url, assets: [] }, 'asset'), '');
  assert.equal(pickDownloadUrl(null, 'release'), '');
});
