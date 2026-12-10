'use strict';

// 来自更新器的错误文本在显示给渲染进程之前先脱敏：
// 去掉 URL 里的 userinfo 和查询串，去掉 GitHub 凭据形式的串。

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>`]+/gi;
const TOKEN_PATTERN = /(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}/g;

function redactUrl(match) {
  try {
    const url = new URL(match);
    url.username = '';
    url.password = '';
    url.search = '';
    return url.toString();
  } catch (err) {
    return match.split('?')[0];
  }
}

/** @param {unknown} text */
function redactSecrets(text) {
  const source = text === null || text === undefined ? '' : String(text);
  return source.replace(URL_PATTERN, redactUrl).replace(TOKEN_PATTERN, '[已隐藏]');
}

/**
 * 给事件回调用的脱敏：字符串和 Error 整体重写，普通对象与数组逐层复制后脱敏；
 * 更新器内部的自定义对象原样返回，避免改坏它们。
 */
function redactValue(value, seen) {
  const visited = seen || new WeakSet();
  if (typeof value === 'string') return redactSecrets(value);
  if (value instanceof Error) {
    const copy = new Error(redactSecrets(value.message));
    copy.name = value.name;
    if (value.code !== undefined) copy.code = value.code;
    if (value.stack) copy.stack = redactSecrets(String(value.stack));
    return copy;
  }
  if (!value || typeof value !== 'object') return value;
  if (visited.has(value)) return value;
  visited.add(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, visited));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const copy = {};
  for (const key of Object.keys(value)) copy[key] = redactValue(value[key], visited);
  return copy;
}

module.exports = { redactSecrets, redactValue };
