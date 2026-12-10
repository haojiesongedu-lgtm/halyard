'use strict';

// 语义化版本比较：去掉前缀 v，数字段按数值比较（0.1.10 > 0.1.9），
// 预发布版本低于同核心版本的正式版，构建元数据不参与比较。

const PATTERN = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

/** 解析版本号；无法识别时返回 null。 */
function parseVersion(value) {
  const text = String(value === null || value === undefined ? '' : value).trim().replace(/^[vV]/, '');
  if (!text) return null;
  const match = PATTERN.exec(text);
  if (!match) return null;
  return {
    text,
    numbers: [match[1], match[2], match[3], match[4]].map((part) => (part === undefined ? 0 : Number(part))),
    prerelease: match[5] ? match[5].split('.') : [],
  };
}

function comparePrerelease(left, right) {
  if (!left.length && !right.length) return 0;
  if (!left.length) return 1; // 正式版高于预发布版
  if (!right.length) return -1;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      const diff = Number(a) - Number(b);
      if (diff !== 0) return diff > 0 ? 1 : -1;
    } else if (aNumeric !== bNumeric) {
      return aNumeric ? -1 : 1; // 数字标识符低于字母标识符
    } else if (a !== b) {
      return a > b ? 1 : -1;
    }
  }
  return 0;
}

/** 比较两个版本号：a 大返回 1，相等返回 0，a 小返回 -1；任一无法解析时返回 null。 */
function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < left.numbers.length; i += 1) {
    if (left.numbers[i] !== right.numbers[i]) return left.numbers[i] > right.numbers[i] ? 1 : -1;
  }
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** candidate 是否比 current 新。无法解析的版本号一律当作「不更新」。 */
function isNewerVersion(candidate, current) {
  const result = compareVersions(candidate, current);
  return result === 1;
}

module.exports = { parseVersion, compareVersions, isNewerVersion };
