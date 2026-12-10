'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseVersion, compareVersions, isNewerVersion } = require('../../src/main/version');

test('去掉前缀 v 后再比较', () => {
  assert.equal(compareVersions('v0.1.1', '0.1.1'), 0);
  assert.equal(compareVersions('V1.0.0', 'v1.0.0'), 0);
  assert.equal(parseVersion(' v0.2.3 ').text, '0.2.3');
  assert.equal(isNewerVersion('v0.1.2', 'v0.1.1'), true);
});

test('数字段按数值比较：0.1.10 大于 0.1.9', () => {
  assert.equal(compareVersions('0.1.10', '0.1.9'), 1);
  assert.equal(compareVersions('0.1.9', '0.1.10'), -1);
  assert.equal(compareVersions('0.2.0', '0.10.0'), -1);
  assert.equal(isNewerVersion('0.1.10', '0.1.9'), true);
  assert.equal(isNewerVersion('0.1.9', '0.1.10'), false);
});

test('相同版本算最新', () => {
  assert.equal(compareVersions('0.1.1', '0.1.1'), 0);
  assert.equal(isNewerVersion('0.1.1', '0.1.1'), false);
});

test('比当前旧的版本不提示', () => {
  assert.equal(isNewerVersion('0.1.0', '0.1.1'), false);
  assert.equal(isNewerVersion('v0.0.9', '0.1.1'), false);
  assert.equal(isNewerVersion('0.1.1', '0.2.0'), false);
});

test('缺省的段按 0 处理', () => {
  assert.equal(compareVersions('1.2', '1.2.0'), 0);
  assert.equal(compareVersions('1.2.1', '1.2'), 1);
});

test('预发布版本低于同核心版本的正式版', () => {
  assert.equal(compareVersions('1.0.0-beta.1', '1.0.0'), -1);
  assert.equal(compareVersions('1.0.0', '1.0.0-beta.1'), 1);
  assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.10'), -1);
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-beta'), -1);
  assert.equal(compareVersions('1.0.0-1', '1.0.0-alpha'), -1);
  assert.equal(isNewerVersion('1.0.0-beta.1', '0.9.0'), true);
  assert.equal(isNewerVersion('1.0.0-beta.1', '1.0.0'), false);
});

test('构建元数据不参与比较', () => {
  assert.equal(compareVersions('1.0.0+build.5', '1.0.0'), 0);
});

test('无法解析的版本号一律不当作更新', () => {
  assert.equal(parseVersion(''), null);
  assert.equal(parseVersion('latest'), null);
  assert.equal(parseVersion('v'), null);
  assert.equal(parseVersion(null), null);
  assert.equal(compareVersions('latest', '0.1.1'), null);
  assert.equal(compareVersions('0.1.1', 'nightly'), null);
  assert.equal(isNewerVersion('latest', '0.1.1'), false);
  assert.equal(isNewerVersion('0.1.2', 'nightly'), false);
});
