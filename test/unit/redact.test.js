'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { redactSecrets, redactValue } = require('../../src/main/redact');

test('去掉 URL 的 userinfo 和查询串', () => {
  const text = redactSecrets('GET https://user:pass@api.github.com/repos/o/r?token=abc123 failed');
  assert.equal(text.includes('user:pass'), false);
  assert.equal(text.includes('token=abc123'), false);
  assert.match(text, /api\.github\.com\/repos\/o\/r/);
});

test('去掉 GitHub 凭据形式的串', () => {
  const tokens = [
    'ghp_abcdefghijklmnop',
    'gho_abcdefghijklmnop',
    'ghu_abcdefghijklmnop',
    'ghs_abcdefghijklmnop',
    'ghr_abcdefghijklmnop',
    'github_pat_abcdefghijklmnop',
  ];
  for (const token of tokens) {
    const text = redactSecrets(`凭据 ${token} 出现在地址里`);
    assert.equal(text.includes(token), false, token);
    assert.match(text, /\[已隐藏\]/);
  }
});

test('普通文本原样保留', () => {
  assert.equal(redactSecrets('下载更新失败：磁盘满了'), '下载更新失败：磁盘满了');
  assert.equal(redactSecrets(''), '');
  assert.equal(redactSecrets(null), '');
  assert.equal(redactSecrets(undefined), '');
});

test('事件参数里的字符串、Error 和普通对象都脱敏', () => {
  const error = redactValue(new Error('https://u:p@api.github.com/x?token=ghp_abcdefghijklmnop'));
  assert.equal(error.message.includes('ghp_'), false);
  assert.equal(error.message.includes('u:p@'), false);
  assert.equal(String(error.stack).includes('ghp_'), false);

  const info = redactValue({
    percent: 50,
    url: 'https://api.github.com/a?token=ghs_abcdefghijklmnop',
    nested: ['ghp_abcdefghijklmnop'],
  });
  assert.equal(info.percent, 50);
  const text = JSON.stringify(info);
  assert.equal(text.includes('ghs_'), false);
  assert.equal(text.includes('ghp_'), false);
  assert.equal(text.includes('token='), false);
});

test('不是普通对象的参数原样返回', () => {
  const token = { value: 'ghp_abcdefghijklmnop' };
  class Internal {
    constructor() {
      this.value = 'ghp_abcdefghijklmnop';
    }
  }
  assert.equal(redactValue(token) !== token, true, '普通对象会复制一份');
  const internal = new Internal();
  assert.equal(redactValue(internal), internal);
});
