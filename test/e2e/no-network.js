'use strict';

// 端到端的联网守卫：只在源码模式下通过命令行 `--require <本文件>`（必须放在应用路径之前，
// 放在后面或用 -r 都不会在主进程加载）注入主进程，记录每一次 node:http / node:https 请求
// 到 HALYARD_E2E_NET_LOG 指定的文件。
// 加载时先写一行 `guard-loaded`，端到端据此确认守卫真的生效；统计请求时忽略这一行。
// 只记录、不拦截。打包模式无法注入（Playwright 会删掉 NODE_OPTIONS，打包应用也不支持
// --require），所以打包模式不声称有守卫。

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');

const logFile = process.env.HALYARD_E2E_NET_LOG || '';

function describe(target) {
  if (typeof target === 'string') return target;
  if (!target) return '';
  return target.href || target.host || target.hostname || target.path || '';
}

function record(kind, target) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, `${kind} ${describe(target)}\n`);
  } catch (err) {
    /* 记录失败不影响端到端结论 */
  }
}

function markLoaded() {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, 'guard-loaded\n');
  } catch (err) {
    /* 标记写不进去时，端到端会因找不到这一行而失败 */
  }
}

markLoaded();

for (const [name, mod] of [['http', http], ['https', https]]) {
  const originalRequest = mod.request;
  mod.request = function patchedRequest(...args) {
    record(`${name}.request`, args[0]);
    return originalRequest.apply(this, args);
  };
  const originalGet = mod.get;
  mod.get = function patchedGet(...args) {
    record(`${name}.get`, args[0]);
    return originalGet.apply(this, args);
  };
}
