'use strict';

// 下载入口的地址校验：只允许打开 github.com 上的 https 链接。

function isSafeGithubUrl(value) {
  let url;
  try {
    url = new URL(String(value || ''));
  } catch (err) {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  const host = url.hostname.toLowerCase();
  return host === 'github.com' || host === 'www.github.com';
}

/** 从一个版本里挑下载地址：优先本机架构的 macOS zip 资产，否则退回 Release 页面。 */
function pickDownloadUrl(latest, target, arch) {
  if (!latest) return '';
  const assets = Array.isArray(latest.assets) ? latest.assets : [];
  if (target === 'asset') {
    const want = String(arch || process.arch || '');
    const zip = assets.filter((asset) => /\.zip$/i.test(asset.name));
    const match =
      (want && zip.find((asset) => asset.name.includes(want))) ||
      zip.find((asset) => /mac/i.test(asset.name)) ||
      zip[0];
    return match ? match.url : '';
  }
  return latest.url || '';
}

module.exports = { isSafeGithubUrl, pickDownloadUrl };
