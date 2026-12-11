'use strict';

// 端到端的联网守卫：通过 NODE_OPTIONS=--require 注入主进程，
// 记录每一次 node:http / node:https 请求到 HALYARD_E2E_NET_LOG 指定的文件。
// 只记录、不拦截；端到端结束时断言这个文件里没有任何请求记录。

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
