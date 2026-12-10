'use strict';

// 端到端验证：用真实的 Electron 窗口走完整条工作流，并在关键状态截图。
// 用法：node test/e2e/run.js [--verbose]
//      HALYARD_E2E_APP=<打包后的可执行文件> node test/e2e/run.js   改成验证打包产物

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { _electron: electron } = require('playwright-core');

const ROOT = path.join(__dirname, '..', '..');
const SHOTS = path.join(ROOT, 'screenshots');
const ELECTRON = require('electron');
const PACKAGED = process.env.HALYARD_E2E_APP || '';
const VERBOSE = process.argv.includes('--verbose');

const created = [];
const results = [];
const consoleErrors = [];

function log(line) {
  process.stdout.write(`${line}\n`);
}

function step(name, fn) {
  return async () => {
    const started = Date.now();
    try {
      const detail = await fn();
      results.push({ name, ok: true, ms: Date.now() - started, detail: detail || '' });
      log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`);
    } catch (err) {
      results.push({ name, ok: false, ms: Date.now() - started, detail: err && err.message ? err.message : String(err) });
      log(`  ✖ ${name}\n      ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n      ') : err}`);
    }
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(dir);
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      GIT_AUTHOR_NAME: 'Halyard E2E',
      GIT_AUTHOR_EMAIL: 'e2e@example.com',
      GIT_COMMITTER_NAME: 'Halyard E2E',
      GIT_COMMITTER_EMAIL: 'e2e@example.com',
    }),
  }).trim();
}

function makeRepo() {
  const container = tempDir('halyard-e2e-case-');
  const repo = path.join(container, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);
  return { container, repo };
}

function makeFakeAgentBin(options) {
  const opts = options || {};
  const bin = tempDir('halyard-e2e-bin-');
  const file = path.join(bin, 'claude');
  const lines = [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "fake-agent 1.0"; exit 0; fi',
    'echo "FAKE-AGENT-READY"',
    'stty -echo 2>/dev/null',
  ];
  if (opts.exitEarly) lines.push('exit 0');
  else lines.push('cat');
  lines.push('');
  fs.writeFileSync(file, lines.join('\n'), { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return bin;
}

async function launch(options) {
  const env = Object.assign({}, process.env, { PATH: options.pathEnv });
  if (options.noPathFallback) env.HALYARD_NO_PATH_FALLBACK = '1';
  else delete env.HALYARD_NO_PATH_FALLBACK;
  const app = await electron.launch(
    PACKAGED
      ? {
          executablePath: PACKAGED,
          args: [`--user-data-dir=${options.userDataDir}`],
          cwd: ROOT,
          env,
        }
      : {
          executablePath: ELECTRON,
          args: [ROOT, `--user-data-dir=${options.userDataDir}`],
          cwd: ROOT,
          env,
        }
  );
  const page = await app.firstWindow();
  page.on('pageerror', (err) => consoleErrors.push(`pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(`console.error: ${msg.text()}`);
  });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForSelector('.topbar');
  return { app, page };
}

function getState(page) {
  return page.evaluate(() => window.halyard.invoke('state').then((res) => res.state));
}

async function waitForText(page, text, timeout) {
  await page.waitForFunction(
    (needle) => document.body.innerText.includes(needle),
    text,
    { timeout: timeout || 10000 }
  );
}

async function shot(page, name) {
  const file = path.join(SHOTS, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file });
  return file;
}

function bufferText(page, sessionId) {
  return page.evaluate((id) => window.Halyard.terminals.bufferText(id, 400), sessionId);
}

/** 终端里长路径会被折行，匹配前把换行去掉。 */
function flatten(text) {
  return String(text || '').replace(/[\r\n]/g, '');
}

async function waitForBuffer(page, sessionId, needle, timeout) {
  const deadline = Date.now() + (timeout || 12000);
  const matcher = needle instanceof RegExp ? needle : flatten(needle);
  let last = '';
  while (Date.now() < deadline) {
    last = await bufferText(page, sessionId);
    const flat = flatten(last);
    if (matcher instanceof RegExp ? matcher.test(flat) : flat.includes(matcher)) return flat;
    await page.waitForTimeout(150);
  }
  throw new Error(`终端输出里没有找到「${needle}」；最近内容：${last.slice(-200).replace(/\n/g, ' ⏎ ')}`);
}

async function runInTerminal(page, sessionId, command, expect) {
  await page.focus('.term-pane[data-active="true"] .xterm-helper-textarea');
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
  return waitForBuffer(page, sessionId, expect || command);
}

async function waitForAgentSession(page, timeout) {
  const deadline = Date.now() + (timeout || 10000);
  while (Date.now() < deadline) {
    const state = await getState(page);
    const session = state.sessions.find((item) => item.kind === 'agent');
    if (session) return session;
    await page.waitForTimeout(150);
  }
  throw new Error('没有出现代理会话');
}

function sessionsOf(state, worktreePath) {
  return state.sessions.filter((session) => session.worktreePath === worktreePath);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return false;
  }
}

async function waitForGone(pid, timeout) {
  const deadline = Date.now() + (timeout || 8000);
  while (Date.now() < deadline) {
    if (!alive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`进程 ${pid} 仍然存活`);
}

/* ------------------------------------------------------------------ */

async function phaseMainFlow() {
  log('\n阶段一：主流程（临时 Git 仓库 + 假代理）');
  const { container, repo } = makeRepo();
  const fakeBin = makeFakeAgentBin();
  const dataDir = tempDir('halyard-e2e-data-');
  let ctx = await launch({ userDataDir: dataDir, pathEnv: `${fakeBin}:${process.env.PATH}` });
  let page = ctx.page;

  const mainWorktree = { path: '' };
  const secondWorktree = { path: '' };
  let taskId = '';

  await step('首次启动显示空状态并提示第一步', async () => {
    await waitForText(page, '还没有打开任何仓库');
    await waitForText(page, '第一步：选择一个已有的 Git 仓库目录');
    await page.waitForFunction(() => !document.body.innerText.includes('正在检测代理'), null, { timeout: 15000 });
    const file = await shot(page, '01-first-run-empty.png');
    return `截图 ${path.basename(file)}`;
  })();

  await step('目录不是 Git 仓库时给出明确提示', async () => {
    const plain = tempDir('halyard-e2e-plain-');
    await page.fill('[data-focus-key="projectPath"]', plain);
    await page.click('form.path-form button[type="submit"]');
    await waitForText(page, '该目录不是 Git 仓库');
    const file = await shot(page, '05-error-not-a-repo.png');
    return `截图 ${path.basename(file)}`;
  })();

  await step('目录不存在时给出明确提示', async () => {
    await page.click('button:has-text("知道了")');
    await waitForText(page, '还没有打开任何仓库');
    await page.fill('[data-focus-key="projectPath"]', path.join(container, 'no-such-dir'));
    await page.click('form.path-form button[type="submit"]');
    await waitForText(page, '目录不存在');
    return '提示「目录不存在」';
  })();

  await step('打开真实仓库并列出 worktree', async () => {
    await page.click('button:has-text("知道了")');
    await waitForText(page, '还没有打开任何仓库');
    await page.fill('[data-focus-key="projectPath"]', repo);
    await page.click('form.path-form button[type="submit"]');
    await page.waitForSelector('.worktree-row');
    const state = await getState(page);
    assert(state.worktrees.length === 1, `期望 1 个工作区，实际 ${state.worktrees.length}`);
    mainWorktree.path = state.worktrees[0].path;
    assert(state.worktrees[0].branch === 'main', '主工作区分支应为 main');
    return `工作区 ${mainWorktree.path}（main）`;
  })();

  await step('创建绑定新分支的隔离工作区', async () => {
    await page.click('.sidebar-foot button');
    await page.waitForSelector('.modal');
    await page.fill('[data-focus-key="wtBranch"]', 'feat/login');
    await page.waitForFunction(() => {
      const input = document.querySelector('[data-focus-key="wtPath"]');
      return input && input.value.includes('feat-login');
    });
    await page.click('.modal .btn-primary');
    await page.waitForFunction(() => document.querySelectorAll('.worktree-row').length === 2);
    const state = await getState(page);
    const created = state.worktrees.find((wt) => wt.branch === 'feat/login');
    assert(created, '没有找到 feat/login 工作区');
    secondWorktree.path = created.path;
    const branch = git(created.path, ['rev-parse', '--abbrev-ref', 'HEAD']);
    assert(branch === 'feat/login', `磁盘上的分支是 ${branch}`);
    const list = git(repo, ['worktree', 'list']);
    assert(list.split('\n').length === 2, 'git worktree list 应有两条');
    assert(state.selectedWorktree === created.path, '新工作区应被选中');
    return `${created.path}（${branch}）`;
  })();

  await step('重复分支名给出明确的中文错误', async () => {
    await page.click('.sidebar-foot button');
    await page.waitForSelector('.modal');
    await page.fill('[data-focus-key="wtBranch"]', 'feat/login');
    await page.click('.modal .btn-primary');
    await page.waitForSelector('.modal .error-box');
    const text = await page.textContent('.modal .error-box');
    assert(text.includes('已经存在'), `错误文案不对：${text}`);
    const file = await shot(page, '04-error-duplicate-branch.png');
    await page.click('.modal .modal-actions .btn:not(.btn-primary)');
    await page.waitForFunction(() => !document.querySelector('.modal'));
    return `截图 ${path.basename(file)}`;
  })();

  await step('工作区终端的工作目录正确（主工作区）', async () => {
    await page.click('.worktree-row:nth-child(1)');
    await page.waitForFunction(() => document.querySelector('.ws-title h1 span')?.textContent === 'main');
    await page.click('.ws-actions .btn');
    await page.waitForSelector('.term-pane[data-active="true"] .xterm-helper-textarea');
    const state = await getState(page);
    const session = sessionsOf(state, mainWorktree.path)[0];
    assert(session, '主工作区没有终端会话');
    await runInTerminal(page, session.id, 'pwd', mainWorktree.path);
    return `会话 ${session.id.slice(0, 12)}… 的 pwd = ${mainWorktree.path}`;
  })();

  await step('第二个工作区的终端工作目录正确，且两个终端可切换', async () => {
    await page.click('.worktree-row:nth-child(2)');
    await page.waitForFunction(() => document.querySelector('.ws-title h1 span')?.textContent === 'feat/login');
    await page.click('.ws-actions .btn');
    await page.waitForFunction(() => document.querySelectorAll('.tab').length === 1);
    const state = await getState(page);
    const session = sessionsOf(state, secondWorktree.path)[0];
    assert(session, '第二个工作区没有终端会话');
    await runInTerminal(page, session.id, 'pwd', secondWorktree.path);

    await page.click('.worktree-row:nth-child(1)');
    await page.waitForFunction(() => document.querySelectorAll('.tab').length === 1);
    const back = await getState(page);
    const first = sessionsOf(back, mainWorktree.path)[0];
    const text = await bufferText(page, first.id);
    assert(text.includes(mainWorktree.path), '切回主工作区后看不到原来的输出');
    return `两个终端各自保持正确目录`;
  })();

  await step('窗口缩放时终端跟随 resize', async () => {
    const state = await getState(page);
    const session = sessionsOf(state, mainWorktree.path)[0];
    const before = await page.evaluate((id) => {
      const view = window.Halyard.terminals.getView(id);
      return { cols: view.term.cols, rows: view.term.rows };
    }, session.id);

    await ctx.app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setSize(1000, 640);
    });
    await page.waitForFunction(
      (args) => {
        const view = window.Halyard.terminals.getView(args.id);
        return view && view.term.cols !== args.cols;
      },
      { id: session.id, cols: before.cols },
      { timeout: 8000 }
    );
    const after = await page.evaluate((id) => {
      const view = window.Halyard.terminals.getView(id);
      return { cols: view.term.cols, rows: view.term.rows };
    }, session.id);
    await runInTerminal(page, session.id, 'stty size', `${after.rows} ${after.cols}`);
    // 缩放验证完就恢复默认窗口尺寸，后面的截图按用户实际看到的默认布局拍。
    await ctx.app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.setSize(1280, 820);
    });
    await page.waitForTimeout(400);
    return `${before.cols}×${before.rows} → ${after.cols}×${after.rows}，stty size 已一致`;
  })();

  await step('创建任务并指向第二个工作区', async () => {
    await page.click('.tasks .panel-head .btn');
    await page.fill('[data-focus-key="taskTitle"]', '修复登录跳转');
    await page.fill('[data-focus-key="taskDescription"]', '点击登录后跳到空白页，需要修好。');
    await page.selectOption('[data-focus-key="taskWorktree"]', secondWorktree.path);
    await page.click('.task-form .btn-primary');
    await page.waitForSelector('.task-row');
    const state = await getState(page);
    assert(state.tasks.length === 1, '任务没有保存');
    taskId = state.tasks[0].id;
    assert(state.tasks[0].worktreePath === secondWorktree.path, '任务的工作区不对');
    return `任务 ${state.tasks[0].title}`;
  })();

  await step('从任务打开对应工作区的终端', async () => {
    await page.click('.worktree-row:nth-child(2)');
    await page.waitForFunction(() => document.querySelector('.ws-title h1 span')?.textContent === 'feat/login');
    for (let i = 0; i < 5 && (await page.locator('.tab .tab-close').count()) > 0; i += 1) {
      await page.click('.tab .tab-close');
      await page.waitForTimeout(250);
    }
    await page.waitForFunction(() => document.querySelectorAll('.tab').length === 0);

    await page.click('.task-row');
    await page.waitForSelector('.task-detail .detail-actions .btn-outline');
    await page.click('.task-detail .detail-actions .btn-outline');
    await page.waitForSelector('.term-pane[data-active="true"] .xterm-helper-textarea');
    const state = await getState(page);
    const session = sessionsOf(state, secondWorktree.path)[0];
    assert(session, '没有为任务启动终端');
    await runInTerminal(page, session.id, 'pwd', secondWorktree.path);
    return `终端落在 ${secondWorktree.path}`;
  })();

  await step('交接前必须确认；确认后只启动代理，不写入任务文本', async () => {
    await page.click('.task-detail .detail-actions .btn-primary');
    await page.waitForSelector('.modal .prompt-preview', { timeout: 10000 }).catch(async () => {
      const shown = await page.textContent('.modal').catch(() => '（没有弹层）');
      throw new Error(`没有出现任务文本预览，弹层内容：${shown}`);
    });
    const preview = await page.textContent('.modal .prompt-preview');
    assert(preview.includes('任务：修复登录跳转'), '任务文本预览不对');
    const copyButtons = await page.locator('.modal .field-head button', { hasText: '复制任务文本' }).count();
    assert(copyButtons === 1, '任务文本旁边应该有一键复制按钮');
    const file = await shot(page, '03-task-handoff-confirm.png');

    const before = await getState(page);
    assert(before.handoffs.length === 0, '确认前不应有交接记录');

    await page.click('.modal .btn-primary');
    await page.waitForFunction(() => !document.querySelector('.modal'), null, { timeout: 8000 });
    const session = await waitForAgentSession(page);
    await waitForBuffer(page, session.id, 'FAKE-AGENT-READY');
    await page.waitForTimeout(3000);

    const text = flatten(await bufferText(page, session.id));
    assert(!text.includes('修复登录跳转'), `终端里出现了任务文本：${text.slice(-200)}`);
    assert(!text.includes('任务：'), `终端里出现了任务文本：${text.slice(-200)}`);

    const after = await getState(page);
    assert(after.handoffs.length === 1, '交接记录没有保存');
    assert(after.handoffs[0].status === 'started', `交接状态是 ${after.handoffs[0].status}`);
    const task = after.tasks.find((item) => item.id === taskId);
    assert(task.status === 'doing', '任务状态应变为进行中');
    return `截图 ${path.basename(file)}；交接状态 ${after.handoffs[0].status}，等待 3 秒后终端里没有任务文本`;
  })();

  await step('用户自己把任务文本粘贴进终端后，代理能收到', async () => {
    const state = await getState(page);
    const handoff = state.handoffs[0];
    const session = state.sessions.find((item) => item.id === handoff.sessionId);
    assert(session, '找不到代理会话');
    await page.click(`.tab[data-session="${session.id}"]`);
    await page.waitForSelector('.term-pane[data-active="true"] .xterm-helper-textarea');
    await page.focus('.term-pane[data-active="true"] .xterm-helper-textarea');
    await page.keyboard.insertText(handoff.prompt);
    await page.keyboard.press('Enter');
    await waitForBuffer(page, session.id, '任务：修复登录跳转');
    const after = await getState(page);
    assert(after.handoffs[0].status === 'started', `交接状态是 ${after.handoffs[0].status}`);
    return '代理收到了用户粘贴的任务文本';
  })();

  await step('工作区与终端界面截图', async () => {
    await page.click('.worktree-row:nth-child(2)');
    await page.waitForTimeout(400);
    const file = await shot(page, '02-workspace-terminal.png');
    return `截图 ${path.basename(file)}`;
  })();

  await step('关闭终端后会话被清理，进程不残留', async () => {
    await page.click('.tabs .btn-icon');
    await page.waitForFunction(() => document.querySelectorAll('.tab').length >= 2);
    const state = await getState(page);
    const shells = sessionsOf(state, secondWorktree.path).filter((item) => item.kind === 'shell');
    const session = shells[shells.length - 1];
    assert(session, '没有可关闭的终端');

    await runInTerminal(page, session.id, 'sleep 300 & echo BG=$!', /BG=\d+/);
    const text = flatten(await bufferText(page, session.id));
    const match = text.match(/BG=(\d+)/);
    assert(match, '没有拿到后台任务 pid');
    const pid = Number(match[1]);
    assert(alive(pid), '后台任务应该还在运行');

    await page.click(`.tab[data-session="${session.id}"] .tab-close`);
    await page.waitForFunction((id) => !document.querySelector(`.tab[data-session="${id}"]`), session.id, { timeout: 8000 });
    await waitForGone(pid);
    const after = await getState(page);
    assert(!after.sessions.some((item) => item.id === session.id), '会话记录没有清理');
    return `后台进程 ${pid} 已退出，会话记录已移除`;
  })();

  await step('重启后恢复项目、工作区、任务与交接记录，终端显示已退出', async () => {
    const before = await getState(page);
    assert(before.sessions.some((item) => item.state === 'running'), '重启前应有运行中的终端');
    await ctx.app.close();

    ctx = await launch({ userDataDir: dataDir, pathEnv: `${fakeBin}:${process.env.PATH}` });
    page = ctx.page;
    await page.waitForSelector('.worktree-row');
    const state = await getState(page);
    assert(state.worktrees.length === 2, `恢复后工作区数量是 ${state.worktrees.length}`);
    assert(state.tasks.length === 1, '任务没有恢复');
    assert(state.handoffs.length === 1, '交接记录没有恢复');
    assert(state.handoffs[0].status === 'exited', `重启后交接状态应为已退出，实际是 ${state.handoffs[0].status}`);
    assert(state.sessions.length > 0, '会话记录没有恢复');
    assert(state.sessions.every((item) => item.state === 'exited'), '重启后不应有运行中的会话');
    await waitForText(page, '会话已退出');
    const file = await shot(page, '06-restart-exited-terminal.png');
    return `截图 ${path.basename(file)}；${state.sessions.length} 个会话全部标记为已退出`;
  })();

  await step('记录文件写在应用数据目录里', async () => {
    const file = path.join(dataDir, 'workbench.json');
    assert(fs.existsSync(file), `没有找到 ${file}`);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert(saved.tasks.length === 1 && saved.handoffs.length === 1, '记录文件内容不对');
    return `${file}`;
  })();

  await ctx.app.close();
  return { dataDir, repo };
}

async function phaseNoAgent() {
  log('\n阶段二：本机没有可用代理时的提示（PATH 里没有代理命令）');
  const { repo } = makeRepo();
  const dataDir = tempDir('halyard-e2e-noagent-');
  const { app, page } = await launch({ userDataDir: dataDir, pathEnv: '/usr/bin:/bin', noPathFallback: true });

  await step('没有代理时顶栏与任务面板都给出提示', async () => {
    await page.fill('[data-focus-key="projectPath"]', repo);
    await page.click('form.path-form button[type="submit"]');
    await page.waitForSelector('.worktree-row');
    const state = await getState(page);
    assert(state.agents.every((agent) => !agent.usable), '这个阶段不应该检测到代理');
    await page.click('.tasks .panel-head .btn');
    await page.fill('[data-focus-key="taskTitle"]', '没有代理也要能记任务');
    await page.selectOption('[data-focus-key="taskWorktree"]', state.worktrees[0].path);
    await page.click('.task-form .btn-primary');
    await page.waitForSelector('.task-row');
    await page.click('.task-row');
    await page.click('.task-detail .detail-actions .btn-primary');
    await page.waitForSelector('.modal .error-box');
    const text = await page.textContent('.modal .error-box');
    assert(text.includes('没有检测到可用的编码代理'), `提示不对：${text}`);
    const file = await shot(page, '07-no-agent-available.png');
    return `截图 ${path.basename(file)}`;
  })();

  await step('没有代理时终端仍然可用', async () => {
    await page.click('.modal .btn');
    await page.waitForFunction(() => !document.querySelector('.modal'));
    await page.click('.ws-actions .btn');
    await page.waitForSelector('.term-pane[data-active="true"] .xterm-helper-textarea');
    const state = await getState(page);
    const session = state.sessions[0];
    await runInTerminal(page, session.id, 'echo TERMINAL-STILL-WORKS', 'TERMINAL-STILL-WORKS');
    const agents = state.agents.filter((agent) => agent.usable);
    assert(agents.length === 0, '这个阶段不应该检测到代理');
    return '终端正常收发，任务已保存';
  })();

  await app.close();
}

async function phaseAgentExitsEarly() {
  log('\n阶段三：代理启动后提前退出（应用如实记录已退出，不写入任何内容）');
  const { repo } = makeRepo();
  const fakeBin = makeFakeAgentBin({ exitEarly: true });
  const dataDir = tempDir('halyard-e2e-early-');
  const { app, page } = await launch({
    userDataDir: dataDir,
    pathEnv: `${fakeBin}:/usr/bin:/bin`,
    noPathFallback: true,
  });

  await step('确认启动后代理提前退出：记录为已退出，终端里没有任务文本', async () => {
    await page.fill('[data-focus-key="projectPath"]', repo);
    await page.click('form.path-form button[type="submit"]');
    await page.waitForSelector('.worktree-row');
    await page.waitForFunction(() => !document.body.innerText.includes('正在检测代理'), null, { timeout: 15000 });
    const opened = await getState(page);
    const usable = opened.agents.filter((agent) => agent.usable);
    assert(
      usable.length === 1 && usable[0].id === 'claude',
      `这个阶段只应该有假代理，实际是 ${usable.map((agent) => agent.id).join('、') || '（无）'}`
    );

    await page.click('.tasks .panel-head .btn');
    await page.fill('[data-focus-key="taskTitle"]', '代理会提前退出');
    await page.selectOption('[data-focus-key="taskWorktree"]', opened.worktrees[0].path);
    await page.click('.task-form .btn-primary');
    await page.waitForSelector('.task-row');
    await page.click('.task-row');
    await page.click('.task-detail .detail-actions .btn-primary');
    await page.waitForSelector('.modal .prompt-preview', { timeout: 10000 });
    await page.click('.modal .btn-primary');
    await page.waitForFunction(() => !document.querySelector('.modal'), null, { timeout: 8000 });

    const session = await waitForAgentSession(page);
    let after = null;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      after = await getState(page);
      const current = after.sessions.find((item) => item.id === session.id);
      if (current && current.state === 'exited') break;
      await page.waitForTimeout(150);
    }
    const exited = after.sessions.find((item) => item.id === session.id);
    assert(exited && exited.state === 'exited', '代理会话没有变成已退出');
    assert(after.handoffs.length === 1, '交接记录没有保存');
    assert(after.handoffs[0].status === 'exited', `交接状态是 ${after.handoffs[0].status}`);

    await waitForBuffer(page, session.id, 'FAKE-AGENT-READY');
    await page.waitForTimeout(1500);
    const later = flatten(await bufferText(page, session.id));
    assert(!later.includes('任务：'), `终端里出现了任务文本：${later.slice(-200)}`);

    await waitForText(page, '代理已退出');
    const file = await shot(page, '08-agent-exited-early.png');
    return `截图 ${path.basename(file)}；交接状态 ${after.handoffs[0].status}`;
  })();

  await app.close();
}

async function main() {
  fs.mkdirSync(SHOTS, { recursive: true });
  const started = Date.now();

  const mainFlow = await phaseMainFlow();
  await phaseNoAgent();
  await phaseAgentExitsEarly();

  const failed = results.filter((item) => !item.ok);
  log(`\n共 ${results.length} 步，通过 ${results.length - failed.length}，失败 ${failed.length}，耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
  if (consoleErrors.length) {
    log(`渲染进程报错 ${consoleErrors.length} 条：`);
    for (const item of consoleErrors.slice(0, 10)) log(`  - ${item}`);
  } else {
    log('渲染进程没有报错。');
  }
  if (VERBOSE) log(JSON.stringify({ results, consoleErrors }, null, 2));

  for (const dir of created.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      /* 清理失败不影响结论 */
    }
  }

  process.exit(failed.length || consoleErrors.length ? 1 : 0);
}

main().catch((err) => {
  log(`端到端脚本异常终止：${err && err.stack ? err.stack : err}`);
  process.exit(1);
});
