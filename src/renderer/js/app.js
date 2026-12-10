/* 界面主逻辑：向主进程要状态、渲染三栏、处理用户操作。
   终端视图由 terminals.js 单独管理，这里只增删面板，不重建 xterm。 */
(function (ns) {
  'use strict';

  const { h, clear, iconEl, formatTime, shortPath, baseName } = ns;
  const api = window.halyard;

  const STATUS_OPTIONS = [
    ['todo', '待办'],
    ['doing', '进行中'],
    ['done', '已完成'],
    ['blocked', '受阻'],
  ];

  const ui = {
    data: null,
    activeSession: new Map(),
    selectedTaskId: null,
    taskForm: null,
    modal: null,
    draft: {},
    openingProject: false,
    dismissedUpdate: '',
  };

  const el = {};

  /* ---------------- 基础设施 ---------------- */

  function data() {
    return ui.data;
  }

  function home() {
    return (ui.data && ui.data.app && ui.data.app.home) || '';
  }

  function worktrees() {
    return (ui.data && ui.data.worktrees) || [];
  }

  function selectedWorktree() {
    const path = ui.data && ui.data.selectedWorktree;
    return worktrees().find((wt) => wt.path === path) || null;
  }

  function sessionsOf(worktreePath) {
    return ((ui.data && ui.data.sessions) || []).filter((s) => s.worktreePath === worktreePath);
  }

  function statusText(status) {
    const found = STATUS_OPTIONS.find((item) => item[0] === status);
    return found ? found[1] : '待办';
  }

  function toast(message, tone) {
    const text = String(message || '').trim();
    if (!text) return;
    const existing = Array.from(el.toasts.children).some((node) => node.dataset.message === text);
    if (existing) return;
    const node = h(
      'div',
      { class: 'toast', dataset: { tone: tone || 'info', message: text } },
      h('span', { text }),
      h('button', { class: 'toast-close', title: '关闭提示', onclick: () => node.remove() }, iconEl('close'))
    );
    el.toasts.appendChild(node);
    setTimeout(() => {
      if (node.isConnected) node.remove();
    }, 8000);
  }

  function showError(err) {
    if (!err) return;
    const detail = err.detail ? `（${String(err.detail).split('\n')[0].slice(0, 120)}）` : '';
    toast(`${err.message || '操作失败'}${detail}`, 'bad');
  }

  async function copyText(text) {
    const value = String(text || '');
    if (!value) return false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch (err) {
      /* 继续走下面的兜底方式 */
    }
    const holder = document.createElement('textarea');
    holder.value = value;
    holder.setAttribute('readonly', 'readonly');
    holder.style.position = 'fixed';
    holder.style.opacity = '0';
    document.body.appendChild(holder);
    holder.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (err) {
      ok = false;
    }
    holder.remove();
    return ok;
  }

  async function copyPrompt(text) {
    const ok = await copyText(text);
    toast(ok ? '任务文本已复制，粘贴到代理终端后回车提交。' : '复制失败，请手动选中任务文本复制。', ok ? 'info' : 'bad');
  }

  /** 某个代理会话对应的任务文本，来自交接记录。 */
  function promptForSession(sessionId) {
    const record = ((ui.data && ui.data.handoffs) || []).find((item) => item.sessionId === sessionId);
    return record ? record.prompt : '';
  }

  async function call(method, payload) {
    try {
      const res = await api.invoke(method, payload);
      if (res && res.ok === true) return res;
      const err = (res && res.error) || { message: '操作失败' };
      return { ok: false, error: err };
    } catch (err) {
      return { ok: false, error: { message: err && err.message ? err.message : '操作失败', detail: '' } };
    }
  }

  function captureFocus() {
    const node = document.activeElement;
    if (!node || !node.dataset || !node.dataset.focusKey) return null;
    return {
      key: node.dataset.focusKey,
      start: typeof node.selectionStart === 'number' ? node.selectionStart : null,
      end: typeof node.selectionEnd === 'number' ? node.selectionEnd : null,
    };
  }

  function restoreFocus(snapshot) {
    if (!snapshot) return;
    const node = document.querySelector(`[data-focus-key="${snapshot.key}"]`);
    if (!node) return;
    node.focus();
    if (snapshot.start !== null && typeof node.setSelectionRange === 'function') {
      try {
        node.setSelectionRange(snapshot.start, snapshot.end);
      } catch (err) {
        /* select 之类的控件不支持选区 */
      }
    }
  }

  function draftInput(key, props) {
    const value = ui.draft[key] === undefined ? '' : ui.draft[key];
    const external = props.oninput;
    return h('input', Object.assign({}, props, {
      value,
      dataset: Object.assign({}, props.dataset || {}, { focusKey: key }),
      oninput: (event) => {
        ui.draft[key] = event.target.value;
        if (typeof external === 'function') external(event);
      },
    }));
  }

  function draftTextarea(key, props) {
    const value = ui.draft[key] === undefined ? '' : ui.draft[key];
    const external = props.oninput;
    return h('textarea', Object.assign({}, props, {
      value,
      dataset: Object.assign({}, props.dataset || {}, { focusKey: key }),
      oninput: (event) => {
        ui.draft[key] = event.target.value;
        if (typeof external === 'function') external(event);
      },
    }));
  }

  function render() {
    if (!ui.data) return;
    const focus = captureFocus();
    renderTopbar();
    renderUpdateBanner();
    renderSidebar();
    renderCenter();
    renderTasks();
    renderModal();
    restoreFocus(focus);
  }

  /* ---------------- 更新 ---------------- */

  function updateState() {
    return (ui.data && ui.data.update) || null;
  }

  function appVersion() {
    return (ui.data && ui.data.app && ui.data.app.version) || '';
  }

  function updateTone(status) {
    if (status === 'available') return 'accent';
    if (status === 'up-to-date') return 'ok';
    if (status === 'checking' || status === 'idle' || status === 'no-release') return 'idle';
    return 'bad';
  }

  function updateIcon(status) {
    if (status === 'checking') return 'refresh';
    if (status === 'available') return 'spark';
    if (status === 'up-to-date') return 'check';
    if (status === 'idle' || status === 'no-release') return 'info';
    return 'alert';
  }

  function formatDate(value) {
    if (!value) return '';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    const pad = (num) => String(num).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function shortenNotes(text) {
    const value = String(text || '').trim();
    return value.length > 400 ? `${value.slice(0, 400)}…` : value;
  }

  function updateActions(update) {
    const latest = update.latest;
    const mode = update.install ? update.install.mode : 'download';
    const download = update.download || { state: 'idle' };
    const actions = [];

    if (mode === 'updater') {
      if (download.state === 'downloaded') {
        actions.push(
          h('button', { class: 'btn btn-primary', onclick: openInstallModal }, iconEl('power'), '安装并重启…')
        );
      } else if (download.state === 'downloading') {
        actions.push(
          h('button', { class: 'btn btn-primary', disabled: true }, iconEl('refresh'), `正在下载 ${download.percent}%`)
        );
      } else {
        actions.push(
          h('button', { class: 'btn btn-primary', onclick: downloadUpdate }, iconEl('download'), '下载更新')
        );
      }
    } else {
      actions.push(
        h('button', { class: 'btn btn-primary', onclick: () => openUpdateDownload('asset') }, iconEl('download'), '在 GitHub 下载')
      );
    }
    actions.push(
      h('button', { class: 'btn btn-outline', onclick: () => openUpdateDownload('release') }, iconEl('external'), '打开发布页')
    );
    actions.push(h('button', { class: 'btn', onclick: () => dismissUpdate(latest.version) }, '稍后'));
    return actions;
  }

  function renderUpdateBanner() {
    clear(el.updateBanner);
    const update = updateState();
    const latest = update && update.latest;
    const visible = Boolean(update && update.status === 'available' && latest && ui.dismissedUpdate !== latest.version);
    el.updateBanner.style.display = visible ? 'flex' : 'none';
    if (!visible) return;

    const mode = update.install ? update.install.mode : 'download';
    const body = h('div', { class: 'banner-body' });
    body.appendChild(
      h(
        'div',
        { class: 'title' },
        iconEl('spark'),
        h('span', { text: `有新版本 ${latest.version}` }),
        formatDate(latest.publishedAt) ? h('span', { class: 'meta', text: `发布于 ${formatDate(latest.publishedAt)}` }) : null
      )
    );
    if (latest.notes) body.appendChild(h('div', { class: 'notes', text: shortenNotes(latest.notes) }));
    if (mode !== 'updater') {
      const reason = (update.install && update.install.reason) || '当前不能自动安装更新。';
      body.appendChild(h('div', { class: 'meta', text: `${reason}请在 GitHub 下载后手动替换应用。` }));
    }
    if (update.download && update.download.state === 'failed') {
      body.appendChild(h('div', { class: 'meta', dataset: { tone: 'bad' }, text: update.download.message }));
    }

    el.updateBanner.appendChild(iconEl('download', 'icon icon-lg'));
    el.updateBanner.appendChild(body);
    el.updateBanner.appendChild(h('div', { class: 'actions' }, updateActions(update)));
  }

  function renderUpdateBlock() {
    const update = updateState();
    const block = h('div', { class: 'update-block' });
    const checking = Boolean(update && update.status === 'checking');
    block.appendChild(
      h(
        'div',
        { class: 'update-row' },
        h('span', { class: 'update-version', text: appVersion() ? `版本 ${appVersion()}` : '版本未知' }),
        h(
          'button',
          { class: 'btn btn-outline btn-small', disabled: checking, onclick: checkUpdate },
          iconEl('refresh'),
          checking ? '正在检查…' : '检查更新'
        )
      )
    );
    if (!update) return block;
    block.appendChild(
      h(
        'div',
        { class: 'update-status', dataset: { tone: updateTone(update.status) } },
        iconEl(updateIcon(update.status)),
        h('span', { text: update.message || '' })
      )
    );
    if (update.detail) block.appendChild(h('div', { class: 'update-detail', text: update.detail }));
    const install = update.install;
    if (update.status === 'available' && install && install.mode !== 'updater' && install.reason) {
      // 侧栏只给简短的中文原因；codesign 的原始输出放进 title，不直接显示。
      block.appendChild(h('div', { class: 'update-gate', title: install.detail || '', text: install.reason }));
    }
    return block;
  }

  /* ---------------- 顶栏 ---------------- */

  function renderTopbar() {
    clear(el.topbar);
    const project = data().project;
    const agents = data().agents || [];
    const usable = agents.filter((agent) => agent.usable);
    const detecting = !data().agentsCheckedAt;

    el.topbar.appendChild(h('span', { class: 'wordmark', text: 'HALYARD' }));
    el.topbar.appendChild(
      h('span', {
        class: 'crumb',
        text: project ? `${project.name} · ${shortPath(project.path, home())}` : '本地开发工作台',
      })
    );
    el.topbar.appendChild(h('span', { class: 'spacer' }));
    el.topbar.appendChild(
      h(
        'button',
        {
          class: 'pill',
          dataset: { tone: detecting ? 'idle' : usable.length ? 'ok' : 'warn' },
          title: '点击重新检测本机编码代理',
          onclick: refreshAgents,
        },
        iconEl(detecting ? 'refresh' : usable.length ? 'spark' : 'alert'),
        detecting ? '正在检测代理…' : usable.length ? `代理 ${usable.length} 个可用` : '未检测到代理'
      )
    );
  }

  /* ---------------- 侧栏 ---------------- */

  function renderSidebar() {
    clear(el.sidebar);
    const project = data().project;
    const error = data().projectError;

    const projectBlock = h('div', { class: 'project-block' });
    projectBlock.appendChild(h('div', { class: 'section-label' }, h('span', { text: '项目' })));
    if (project) {
      projectBlock.appendChild(h('div', { class: 'project-name truncate', text: project.name }));
      projectBlock.appendChild(
        h('div', { class: 'project-path', title: project.path, text: shortPath(project.path, home()) })
      );
      projectBlock.appendChild(
        h(
          'div',
          { class: 'project-actions' },
          h('button', { class: 'btn btn-outline', text: '切换仓库', onclick: chooseProject }),
          h('button', { class: 'btn', text: '关闭', onclick: closeProject })
        )
      );
    } else {
      projectBlock.appendChild(h('div', { class: 'project-empty', text: '还没有打开仓库' }));
      projectBlock.appendChild(
        h(
          'div',
          { class: 'project-actions' },
          h('button', { class: 'btn btn-primary', text: '选择目录…', onclick: chooseProject })
        )
      );
      if (error) {
        projectBlock.appendChild(
          h('div', { class: 'inline-note', dataset: { tone: 'bad' }, text: error.message })
        );
      }
    }
    el.sidebar.appendChild(projectBlock);
    el.sidebar.appendChild(h('div', { class: 'divider' }));

    const label = h(
      'div',
      { class: 'section-label' },
      h('span', { text: '工作区' }),
      h('span', { class: 'grow' }),
      h(
        'button',
        {
          class: 'btn btn-icon',
          title: '刷新工作区列表',
          disabled: !project,
          onclick: refreshWorktrees,
        },
        iconEl('refresh')
      )
    );
    el.sidebar.appendChild(label);

    const list = h('div', { class: 'worktree-list' });
    const listError = data().worktreesError;
    const loading = data().worktreesLoading;

    if (!project) {
      list.appendChild(h('div', { class: 'inline-note', text: '打开仓库后，这里会列出全部 git worktree。' }));
    } else if (loading && !worktrees().length) {
      list.appendChild(h('div', { class: 'inline-note', text: '正在读取工作区…' }));
    } else if (listError && !worktrees().length) {
      list.appendChild(
        h(
          'div',
          { class: 'inline-note', dataset: { tone: 'bad' } },
          h('div', { text: listError.message }),
          listError.detail ? h('div', { class: 'faint', text: listError.detail }) : null,
          h('button', { class: 'btn btn-outline', text: '重试', onclick: refreshWorktrees })
        )
      );
    } else if (!worktrees().length) {
      list.appendChild(h('div', { class: 'inline-note', text: '这个仓库里没有工作区。' }));
    } else {
      for (const wt of worktrees()) {
        const bad = wt.missing || wt.state === 'unreadable';
        const running = sessionsOf(wt.path).filter((s) => s.state === 'running').length;
        list.appendChild(
          h(
            'button',
            {
              class: 'worktree-row',
              'aria-selected': String(wt.path === data().selectedWorktree),
              onclick: () => selectWorktree(wt.path),
            },
            h(
              'div',
              { class: 'row-top' },
              iconEl('branch'),
              h('span', { class: 'branch truncate', text: wt.branchLabel || '未知分支' }),
              h('span', { class: 'badge', text: running ? `${running} 个终端` : '' })
            ),
            h('div', { class: 'path truncate', title: wt.path, text: shortPath(wt.path, home()) }),
            h('div', { class: 'status', dataset: { tone: bad ? 'bad' : 'ok' }, text: wt.statusLabel || '—' })
          )
        );
      }
      if (listError) {
        list.appendChild(
          h('div', { class: 'inline-note', dataset: { tone: 'bad' } }, `${listError.message}（显示的是上次读取的结果）`)
        );
      }
    }
    el.sidebar.appendChild(list);

    const foot = h('div', { class: 'sidebar-foot' });
    foot.appendChild(
      h(
        'button',
        {
          class: 'btn btn-outline btn-block',
          disabled: !project || data().busy.creatingWorktree,
          onclick: openCreateWorktreeModal,
        },
        iconEl('plus'),
        data().busy.creatingWorktree ? '正在创建…' : '新建工作区'
      )
    );
    foot.appendChild(renderUpdateBlock());
    el.sidebar.appendChild(foot);
  }

  /* ---------------- 中栏 ---------------- */

  function placeholderNode(options) {
    const node = h('div', { class: 'placeholder', dataset: { tone: options.tone || 'info' } });
    if (options.icon) node.appendChild(iconEl(options.icon, 'icon icon-lg'));
    if (options.title) node.appendChild(h('h2', { text: options.title }));
    if (options.body) node.appendChild(h('p', { text: options.body }));
    if (options.detail) node.appendChild(h('div', { class: 'detail', text: options.detail }));
    if (options.steps) {
      node.appendChild(
        h(
          'ul',
          { class: 'steps' },
          options.steps.map((step) => h('li', { text: step }))
        )
      );
    }
    if (options.extra) node.appendChild(options.extra);
    if (options.actions) node.appendChild(h('div', { class: 'actions' }, options.actions));
    return node;
  }

  function firstRunPlaceholder() {
    const form = h(
      'form',
      {
        class: 'path-form',
        onsubmit: (event) => {
          event.preventDefault();
          openProjectByPath(ui.draft.projectPath || '');
        },
      },
      draftInput('projectPath', { class: 'input mono', placeholder: '或直接粘贴仓库路径，例如 ~/code/my-app' }),
      h('button', { class: 'btn btn-outline', type: 'submit', text: '打开' })
    );
    return placeholderNode({
      icon: 'folder',
      title: '还没有打开任何仓库',
      body: '第一步：选择一个已有的 Git 仓库目录。打开后会列出它的全部 worktree。',
      steps: ['① 选择仓库 → ② 选定工作区 → ③ 在工作区里开终端 → ④ 记录任务并手动交接给本机代理'],
      extra: form,
      actions: [
        h(
          'button',
          { class: 'btn btn-primary', disabled: ui.openingProject, onclick: chooseProject },
          iconEl('folder'),
          ui.openingProject ? '正在打开…' : '选择目录…'
        ),
      ],
    });
  }

  function notRepoPlaceholder(error) {
    return placeholderNode({
      tone: 'bad',
      icon: 'alert',
      title: error.message || '这个目录打不开',
      body: error.hint || '请换一个目录再试。',
      detail: error.path ? `路径：${shortPath(error.path, home())}` : '',
      actions: [
        h('button', { class: 'btn btn-primary', onclick: chooseProject }, '重新选择目录'),
        h('button', { class: 'btn', onclick: () => clearProjectError() }, '知道了'),
      ],
    });
  }

  function renderCenter() {
    const project = data().project;
    const wt = selectedWorktree();
    const listError = data().worktreesError;
    const loading = data().worktreesLoading;

    let placeholder = null;
    if (!project) {
      placeholder = data().projectError ? notRepoPlaceholder(data().projectError) : firstRunPlaceholder();
    } else if (loading && !worktrees().length) {
      placeholder = placeholderNode({ icon: 'refresh', title: '正在读取仓库…', body: '正在列出这个仓库的 worktree。' });
    } else if (listError && !worktrees().length) {
      placeholder = placeholderNode({
        tone: 'bad',
        icon: 'alert',
        title: listError.message || '读取工作区失败',
        body: listError.detail || '仓库可能已经被移动或删除。',
        actions: [h('button', { class: 'btn btn-primary', onclick: refreshWorktrees }, '重试')],
      });
    } else if (!wt) {
      placeholder = placeholderNode({
        icon: 'branch',
        title: '还没有选定工作区',
        body: worktrees().length
          ? '在左侧点选一个工作区，或者新建一个绑定新分支的隔离工作区。'
          : '这个仓库没有可用的工作区，可以在左侧新建一个。',
        actions: [
          h('button', { class: 'btn btn-primary', onclick: openCreateWorktreeModal }, iconEl('plus'), '新建工作区'),
        ],
      });
    }

    clear(el.placeholder);
    if (placeholder) el.placeholder.appendChild(placeholder);
    const showWorkspace = !placeholder;
    el.placeholder.style.display = showWorkspace ? 'none' : 'flex';
    el.wsHead.style.display = showWorkspace ? 'flex' : 'none';
    el.tabs.style.display = showWorkspace ? 'flex' : 'none';
    el.termArea.style.display = showWorkspace ? 'block' : 'none';
    el.termFoot.style.display = showWorkspace ? 'flex' : 'none';

    if (!showWorkspace) {
      ns.terminals.sync(data().sessions || [], null);
      return;
    }

    renderWorkspaceHead(wt);
    const sessions = sessionsOf(wt.path);
    const activeId = resolveActiveSession(wt.path, sessions);
    renderTabs(wt, sessions, activeId);
    ns.terminals.sync(data().sessions || [], activeId);

    const hasSessions = sessions.length > 0;
    clear(el.termEmpty);
    if (!hasSessions) {
      el.termEmpty.style.display = 'flex';
      el.termEmpty.appendChild(iconEl('terminal', 'icon icon-lg'));
      el.termEmpty.appendChild(h('div', { text: '这个工作区还没有终端。' }));
      el.termEmpty.appendChild(
        h('button', { class: 'btn btn-primary', onclick: () => startTerminal(wt.path) }, iconEl('play'), '启动终端')
      );
    } else {
      el.termEmpty.style.display = 'none';
    }

    clear(el.termFoot);
    const active = sessions.find((s) => s.id === activeId) || null;
    el.termFoot.appendChild(h('span', { class: 'truncate', text: `工作目录：${wt.path}` }));
    el.termFoot.appendChild(h('span', { class: 'spacer', style: { flex: '1' } }));
    if (active) {
      el.termFoot.appendChild(
        h('span', {
          text:
            active.state === 'running'
              ? `${active.title || '终端'} · 运行中`
              : `${active.title || '终端'} · 已退出（${active.exitReason || '未知原因'}）`,
        })
      );
    }
  }

  function renderWorkspaceHead(wt) {
    clear(el.wsHead);
    const title = h('div', { class: 'ws-title' });
    title.appendChild(h('h1', {}, iconEl('branch'), h('span', { text: wt.branchLabel || '未知分支' })));
    title.appendChild(h('div', { class: 'path', title: wt.path, text: wt.path }));
    const meta = h('div', { class: 'meta' });
    meta.appendChild(h('span', { text: wt.statusLabel || '—' }));
    if (wt.upstream) meta.appendChild(h('span', { text: `上游 ${wt.upstream}` }));
    if (wt.head) meta.appendChild(h('span', { class: 'mono', text: wt.head.slice(0, 8) }));
    if (wt.missing) meta.appendChild(h('span', { class: 'error-text', text: '目录不存在，终端无法启动' }));
    title.appendChild(meta);

    const actions = h('div', { class: 'ws-actions' });
    actions.appendChild(
      h('button', { class: 'btn btn-outline', disabled: wt.missing, onclick: () => startTerminal(wt.path) },
        iconEl('terminal'),
        '启动终端'
      )
    );

    el.wsHead.appendChild(title);
    el.wsHead.appendChild(actions);
  }

  function sessionLabel(session, index) {
    if (session.kind === 'agent') return session.title || '代理';
    return index > 0 ? `终端 ${index + 1}` : '终端';
  }

  function renderTabs(wt, sessions, activeId) {
    clear(el.tabs);
    const ordered = sessions.slice().sort((a, b) => a.startedAt - b.startedAt);
    let shellIndex = 0;
    for (const session of ordered) {
      const label = sessionLabel(session, session.kind === 'shell' ? shellIndex : 0);
      if (session.kind === 'shell') shellIndex += 1;
      const tab = h(
        'div',
        {
          class: 'tab',
          role: 'tab',
          dataset: { state: session.state, session: session.id },
          'aria-selected': String(session.id === activeId),
          onclick: () => {
            ui.activeSession.set(wt.path, session.id);
            render();
          },
        },
        iconEl(session.kind === 'agent' ? 'spark' : 'terminal'),
        h('span', { class: 'tab-label', text: label }),
        session.state === 'exited' ? h('span', { class: 'tab-flag', text: '已退出' }) : null,
        h(
          'span',
          {
            class: 'tab-close',
            title: session.state === 'running' ? '关闭终端' : '移除标签',
            onclick: (event) => {
              event.stopPropagation();
              closeSession(session);
            },
          },
          iconEl('close')
        )
      );
      el.tabs.appendChild(tab);
    }
    el.tabs.appendChild(
      h(
        'button',
        { class: 'btn btn-icon', title: '在这个工作区再开一个终端', onclick: () => startTerminal(wt.path) },
        iconEl('plus')
      )
    );
  }

  function resolveActiveSession(worktreePath, sessions) {
    if (!sessions.length) return null;
    const preferred = ui.activeSession.get(worktreePath);
    if (preferred && sessions.some((s) => s.id === preferred)) return preferred;
    const running = sessions.filter((s) => s.state === 'running');
    const pick = (running.length ? running : sessions)[(running.length ? running : sessions).length - 1];
    ui.activeSession.set(worktreePath, pick.id);
    return pick.id;
  }

  /* ---------------- 右栏：任务 ---------------- */

  function renderTasks() {
    clear(el.tasks);
    const project = data().project;
    const tasks = data().tasks || [];
    const handoffs = data().handoffs || [];

    const head = h(
      'div',
      { class: 'panel-head' },
      h('h2', { text: `任务${tasks.length ? ` · ${tasks.length}` : ''}` }),
      h(
        'button',
        {
          class: 'btn btn-outline',
          disabled: !project,
          onclick: () => {
            ui.taskForm = { open: !ui.taskForm };
            ui.draft.taskTitle = '';
            ui.draft.taskDescription = '';
            ui.draft.taskWorktree = selectedWorktree() ? selectedWorktree().path : '';
            ui.draft.taskStatus = 'todo';
            render();
          },
        },
        iconEl('plus'),
        '新建'
      )
    );
    el.tasks.appendChild(head);

    if (ui.taskForm) el.tasks.appendChild(renderTaskForm());

    const list = h('div', { class: 'task-list' });
    if (!project) {
      list.appendChild(h('div', { class: 'inline-note', text: '打开仓库后，可以在这里记录任务并交接给本机代理。' }));
    } else if (!tasks.length) {
      list.appendChild(h('div', { class: 'inline-note', text: '还没有任务。点「新建」记录第一条。' }));
    } else {
      for (const task of tasks) {
        const wt = worktrees().find((item) => item.path === task.worktreePath);
        const meta = task.worktreePath
          ? wt
            ? `${wt.branchLabel} · ${statusText(task.status)}`
            : `工作区已不在当前项目 · ${statusText(task.status)}`
          : `未指定工作区 · ${statusText(task.status)}`;
        list.appendChild(
          h(
            'button',
            {
              class: 'task-row',
              'aria-selected': String(task.id === ui.selectedTaskId),
              onclick: () => {
                ui.selectedTaskId = task.id;
                render();
              },
            },
            h('span', { class: 'dot', dataset: { status: task.status } }),
            h(
              'span',
              { class: 'body' },
              h('span', { class: 'title truncate', text: task.title }),
              h('span', { class: 'meta truncate', text: meta })
            )
          )
        );
      }
    }
    el.tasks.appendChild(list);

    const detail = h('div', { class: 'task-detail' });
    const task = tasks.find((item) => item.id === ui.selectedTaskId) || null;
    if (task) {
      detail.appendChild(renderTaskDetail(task));
      detail.appendChild(renderHandoffBlock(task, handoffs));
    } else if (handoffs.length) {
      detail.appendChild(renderRecentHandoffs(handoffs));
    } else {
      detail.appendChild(
        h('div', {
          class: 'inline-note',
          text: tasks.length ? '点选一条任务查看详情、打开终端或交接给代理。' : '任务会保存在本机，重启应用后仍然在。',
        })
      );
    }
    el.tasks.appendChild(detail);
  }

  function renderTaskForm() {
    const options = worktrees().map((wt) => h('option', { value: wt.path, text: `${wt.branchLabel} — ${baseName(wt.path)}` }));
    const form = h(
      'div',
      { class: 'task-form' },
      h(
        'div',
        { class: 'field' },
        h('label', { text: '标题' }),
        draftInput('taskTitle', { class: 'input', placeholder: '例如：修复登录页跳转' })
      ),
      h(
        'div',
        { class: 'field' },
        h('label', { text: '说明' }),
        draftTextarea('taskDescription', { class: 'textarea', placeholder: '要交给代理的背景、约束和验收标准' })
      ),
      h(
        'div',
        { class: 'row' },
        h(
          'div',
          { class: 'field', style: { flex: '1' } },
          h('label', { text: '目标工作区' }),
          h(
            'select',
            {
              class: 'select',
              dataset: { focusKey: 'taskWorktree' },
              onchange: (event) => {
                ui.draft.taskWorktree = event.target.value;
              },
            },
            h('option', { value: '', text: '（未指定）' }),
            options
          )
        ),
        h(
          'div',
          { class: 'field', style: { width: '108px' } },
          h('label', { text: '状态' }),
          h(
            'select',
            {
              class: 'select',
              dataset: { focusKey: 'taskStatus' },
              onchange: (event) => {
                ui.draft.taskStatus = event.target.value;
              },
            },
            STATUS_OPTIONS.map((item) => h('option', { value: item[0], text: item[1] }))
          )
        )
      ),
      h(
        'div',
        { class: 'row' },
        h('button', { class: 'btn btn-primary', onclick: submitTaskForm }, '保存任务'),
        h(
          'button',
          {
            class: 'btn',
            onclick: () => {
              ui.taskForm = null;
              render();
            },
          },
          '取消'
        )
      )
    );
    const worktreeSelect = form.querySelector('select');
    if (worktreeSelect) worktreeSelect.value = ui.draft.taskWorktree || '';
    const statusSelect = form.querySelectorAll('select')[1];
    if (statusSelect) statusSelect.value = ui.draft.taskStatus || 'todo';
    return form;
  }

  function renderTaskDetail(task) {
    const wrap = h('div', { class: 'task-detail-body' });
    wrap.style.display = 'flex';
    wrap.style.flexDirection = 'column';
    wrap.style.gap = '12px';

    wrap.appendChild(
      h(
        'div',
        { class: 'field' },
        h('label', { text: '标题' }),
        h('input', {
          class: 'input',
          value: task.title,
          dataset: { focusKey: `task-title-${task.id}` },
          onchange: (event) => updateTask(task.id, { title: event.target.value }),
        })
      )
    );
    wrap.appendChild(
      h(
        'div',
        { class: 'field' },
        h('label', { text: '说明' }),
        h('textarea', {
          class: 'textarea',
          value: task.description,
          dataset: { focusKey: `task-desc-${task.id}` },
          onchange: (event) => updateTask(task.id, { description: event.target.value }),
        })
      )
    );
    wrap.appendChild(
      h(
        'div',
        { class: 'field' },
        h('label', { text: '目标工作区' }),
        h(
          'select',
          {
            class: 'select',
            dataset: { focusKey: `task-wt-${task.id}` },
            onchange: (event) => updateTask(task.id, { worktreePath: event.target.value }),
          },
          h('option', { value: '', text: '（未指定）' }),
          worktrees().map((wt) => h('option', { value: wt.path, text: `${wt.branchLabel} — ${baseName(wt.path)}` }))
        )
      )
    );
    const wtSelect = wrap.querySelector('select');
    if (wtSelect) wtSelect.value = task.worktreePath || '';

    wrap.appendChild(
      h(
        'div',
        { class: 'field' },
        h('label', { text: '状态' }),
        h(
          'select',
          {
            class: 'select',
            dataset: { focusKey: `task-status-${task.id}` },
            onchange: (event) => updateTask(task.id, { status: event.target.value }),
          },
          STATUS_OPTIONS.map((item) => h('option', { value: item[0], text: item[1] }))
        )
      )
    );
    const selects = wrap.querySelectorAll('select');
    if (selects[1]) selects[1].value = task.status;

    const wt = worktrees().find((item) => item.path === task.worktreePath) || null;
    const canOpen = Boolean(wt && !wt.missing);
    wrap.appendChild(
      h(
        'div',
        { class: 'detail-actions' },
        h(
          'button',
          {
            class: 'btn btn-outline',
            disabled: !canOpen,
            title: canOpen ? '' : '先为任务指定一个存在的工作区',
            onclick: () => openTerminalForTask(task.id),
          },
          iconEl('terminal'),
          '在终端中打开'
        ),
        h(
          'button',
          { class: 'btn btn-primary', disabled: !canOpen, onclick: () => openHandoffModal(task) },
          iconEl('send'),
          '交接给代理…'
        ),
        h('button', { class: 'btn btn-danger', onclick: () => removeTask(task.id) }, iconEl('trash'), '删除')
      )
    );
    if (!task.worktreePath) {
      wrap.appendChild(h('div', { class: 'inline-note', text: '指定目标工作区后，才能打开终端或交接给代理。' }));
    }
    return wrap;
  }

  function handoffStateLabel(record) {
    switch (record.status) {
      case 'started':
        return { text: '代理已启动，任务文本由你手动提交', tone: '' };
      case 'exited':
        return { text: '代理已退出', tone: '' };
      case 'failed':
        return { text: `失败：${record.error || '未知原因'}`, tone: 'bad' };
      default:
        return { text: record.status, tone: '' };
    }
  }

  function renderHandoffItem(record) {
    const state = handoffStateLabel(record);
    return h(
      'div',
      { class: 'handoff-item' },
      h(
        'div',
        { class: 'line' },
        h('span', { text: record.agentLabel || record.command || '代理' }),
        h('span', { class: 'faint', text: formatTime(record.createdAt) })
      ),
      h('div', { class: 'line' },
        h('span', { class: 'state', dataset: { tone: state.tone }, text: state.text })
      ),
      h('div', { class: 'line' }, h('span', { class: 'faint truncate', text: shortPath(record.worktreePath, home()) }))
    );
  }

  function renderHandoffBlock(task, handoffs) {
    const block = h('div', { class: 'handoff-block' });
    block.appendChild(h('h3', { text: '交接记录' }));
    const mine = handoffs.filter((item) => item.taskId === task.id).slice(0, 6);
    if (!mine.length) {
      block.appendChild(h('div', { class: 'inline-note', text: '这个任务还没有交接过。' }));
    } else {
      for (const record of mine) block.appendChild(renderHandoffItem(record));
    }
    const agents = data().agents || [];
    if (!agents.some((agent) => agent.usable)) {
      block.appendChild(renderNoAgentNote(agents));
    }
    return block;
  }

  function renderNoAgentNote(agents) {
    return h(
      'div',
      { class: 'error-box' },
      h('div', { text: '本机没有检测到可用的编码代理。' }),
      h('div', {
        class: 'detail',
        text: `已查找的命令：${agents.map((agent) => agent.command).join('、')}。终端和任务功能不受影响。`,
      }),
      h(
        'button',
        { class: 'btn btn-outline', style: { marginTop: '8px' }, onclick: refreshAgents },
        iconEl('refresh'),
        '重新检测'
      )
    );
  }

  function renderRecentHandoffs(handoffs) {
    const block = h('div', { class: 'handoff-block' });
    block.appendChild(h('h3', { text: '最近交接' }));
    for (const record of handoffs.slice(0, 6)) block.appendChild(renderHandoffItem(record));
    return block;
  }

  /* ---------------- 弹层 ---------------- */

  function renderModal() {
    clear(el.modalRoot);
    if (!ui.modal) return;

    const backdrop = h('div', {
      class: 'modal-backdrop',
      onclick: (event) => {
        if (event.target === backdrop) closeModal();
      },
    });

    const modal = h('div', { class: 'modal' });
    if (ui.modal.type === 'worktree') buildWorktreeModal(modal);
    else if (ui.modal.type === 'handoff') buildHandoffModal(modal);
    else if (ui.modal.type === 'update-install') buildInstallModal(modal);
    backdrop.appendChild(modal);
    el.modalRoot.appendChild(backdrop);
  }

  function buildWorktreeModal(modal) {
    const state = ui.modal;
    modal.appendChild(h('h2', { text: '新建工作区' }));
    modal.appendChild(
      h('p', { class: 'desc', text: '会在仓库旁边新建一个目录，并绑定到一个新分支，不会影响现有工作区。' })
    );
    modal.appendChild(
      h(
        'div',
        { class: 'field' },
        h('label', { text: '新分支名' }),
        draftInput('wtBranch', {
          class: 'input',
          placeholder: '例如 feat/登录页',
          oninput: onBranchInput,
        })
      )
    );
    modal.appendChild(
      h(
        'div',
        { class: 'field' },
        h('label', { text: '目标目录' }),
        draftInput('wtPath', {
          class: 'input mono',
          placeholder: '工作区要放的位置',
          oninput: () => {
            if (ui.modal) ui.modal.pathTouched = true;
          },
        })
      )
    );
    modal.appendChild(
      h(
        'div',
        { class: 'field' },
        h('label', { text: '基准引用（可选）' }),
        draftInput('wtBase', { class: 'input mono', placeholder: '留空则从当前 HEAD 派生' })
      )
    );
    if (state.error) {
      modal.appendChild(
        h(
          'div',
          { class: 'error-box' },
          h('div', { text: state.error.message }),
          state.error.detail ? h('div', { class: 'detail', text: state.error.detail }) : null
        )
      );
    }
    modal.appendChild(
      h(
        'div',
        { class: 'modal-actions' },
        h('button', { class: 'btn', onclick: closeModal }, '取消'),
        h(
          'button',
          { class: 'btn btn-primary', disabled: state.submitting, onclick: submitCreateWorktree },
          state.submitting ? '正在创建…' : '创建工作区'
        )
      )
    );
  }

  function buildHandoffModal(modal) {
    const state = ui.modal;
    const preview = state.preview;
    modal.appendChild(h('h2', { text: '确认交接给编码代理' }));
    if (state.error) {
      modal.appendChild(
        h(
          'div',
          { class: 'error-box' },
          h('div', { text: state.error.message }),
          state.error.detail ? h('div', { class: 'detail', text: state.error.detail }) : null
        )
      );
      modal.appendChild(h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: closeModal }, '关闭')));
      return;
    }
    if (!preview) {
      modal.appendChild(h('p', { class: 'desc', text: '正在准备任务文本…' }));
      modal.appendChild(h('div', { class: 'modal-actions' }, h('button', { class: 'btn', onclick: closeModal }, '取消')));
      return;
    }

    const agents = (data().agents || []).filter((agent) => agent.usable);
    modal.appendChild(
      h(
        'dl',
        { class: 'kv' },
        h('dt', { text: '任务' }),
        h('dd', { text: preview.task.title }),
        h('dt', { text: '目标工作区' }),
        h('dd', { class: 'mono', text: preview.worktree.path }),
        h('dt', { text: '分支' }),
        h('dd', { text: preview.worktree.branch || '—' })
      )
    );

    const radios = h('div', { class: 'radio-list' });
    for (const agent of agents) {
      radios.appendChild(
        h(
          'label',
          { class: 'radio-item' },
          h('input', {
            type: 'radio',
            name: 'agent',
            value: agent.id,
            checked: agent.id === state.agentId,
            onchange: () => {
              state.agentId = agent.id;
              render();
            },
          }),
          h('span', { text: agent.label }),
          h('span', { class: 'sub mono', text: agent.version || agent.command })
        )
      );
    }
    modal.appendChild(h('div', { class: 'field' }, h('label', { text: '使用哪个代理' }), radios));

    modal.appendChild(
      h(
        'div',
        { class: 'field' },
        h(
          'div',
          { class: 'field-head' },
          h('label', { text: '任务文本' }),
          h(
            'button',
            { class: 'btn btn-outline btn-small', onclick: () => copyPrompt(preview.prompt) },
            '复制任务文本'
          )
        ),
        h('div', { class: 'prompt-preview', text: preview.prompt })
      )
    );
    modal.appendChild(
      h('p', {
        class: 'desc',
        text: '确认后，应用只会在这个工作区的终端里启动所选代理，不会往终端里写任何内容。等代理就绪后，请自己粘贴上面的任务文本并回车提交。',
      })
    );
    modal.appendChild(
      h(
        'div',
        { class: 'modal-actions' },
        h('button', { class: 'btn', onclick: closeModal }, '取消'),
        h(
          'button',
          { class: 'btn btn-primary', disabled: state.submitting || !state.agentId, onclick: submitHandoff },
          state.submitting ? '正在启动…' : '确认启动代理'
        )
      )
    );
  }

  function closeModal() {
    ui.modal = null;
    render();
  }

  function buildInstallModal(modal) {
    const state = ui.modal;
    modal.appendChild(h('h2', { text: '安装更新并重启' }));
    modal.appendChild(
      h('p', {
        class: 'desc',
        text: '确认后应用会先结束下面这些终端、保存工作台状态，然后安装更新并重启。取消则什么都不做。',
      })
    );
    if (state.error) {
      modal.appendChild(
        h(
          'div',
          { class: 'error-box' },
          h('div', { text: state.error.message }),
          state.error.detail ? h('div', { class: 'detail', text: state.error.detail }) : null
        )
      );
    }
    if (state.loading) {
      modal.appendChild(h('p', { class: 'desc', text: '正在读取运行中的终端…' }));
    } else if (!state.running.length) {
      modal.appendChild(h('div', { class: 'inline-note', text: '现在没有运行中的终端。' }));
    } else {
      const list = h('div', { class: 'session-list' });
      for (const session of state.running) {
        list.appendChild(
          h(
            'div',
            { class: 'session-item' },
            iconEl(session.kind === 'agent' ? 'spark' : 'terminal'),
            h('span', { class: 'truncate', text: session.title || '终端' }),
            h('span', { class: 'faint truncate', text: shortPath(session.worktreePath, home()) })
          )
        );
      }
      modal.appendChild(h('div', { class: 'field' }, h('label', { text: `将被终止的会话（${state.running.length}）` }), list));
    }
    modal.appendChild(
      h(
        'div',
        { class: 'modal-actions' },
        h('button', { class: 'btn', onclick: closeModal }, '取消'),
        h(
          'button',
          { class: 'btn btn-primary', disabled: state.loading || state.submitting, onclick: submitInstall },
          state.submitting ? '正在安装…' : '确认安装并重启'
        )
      )
    );
  }

  /* ---------------- 操作 ---------------- */

  async function chooseProject() {
    const res = await call('project.choose');
    if (res.canceled) return;
    if (!res.ok) {
      ui.data.projectError = res.error;
      render();
      return;
    }
    ui.activeSession.clear();
    ui.selectedTaskId = null;
    render();
  }

  async function openProjectByPath(pathText) {
    const target = String(pathText || '').trim();
    if (!target) {
      toast('请先填写仓库路径，或点「选择目录…」。', 'bad');
      return;
    }
    ui.openingProject = true;
    render();
    const res = await call('project.open', { path: target });
    ui.openingProject = false;
    if (res.ok) {
      ui.draft.projectPath = '';
      ui.activeSession.clear();
      ui.selectedTaskId = null;
    }
    render();
  }

  async function closeProject() {
    const res = await call('project.close');
    if (!res.ok) showError(res.error);
    ui.activeSession.clear();
    ui.selectedTaskId = null;
    render();
  }

  function clearProjectError() {
    if (!ui.data) return;
    ui.data.projectError = null;
    render();
  }

  async function refreshWorktrees() {
    const res = await call('worktrees.refresh');
    if (!res.ok) showError(res.error);
  }

  async function selectWorktree(path) {
    const res = await call('worktrees.select', { path });
    if (!res.ok) showError(res.error);
  }

  async function refreshAgents() {
    const res = await call('agents.refresh');
    if (res.ok && ui.data) ui.data.agents = res.agents;
    if (!res.ok) showError(res.error);
    return res;
  }

  async function openCreateWorktreeModal() {
    ui.modal = { type: 'worktree', error: null, submitting: false, pathTouched: false };
    ui.draft.wtBranch = '';
    ui.draft.wtPath = '';
    ui.draft.wtBase = '';
    render();
    const res = await call('worktrees.previewPath', { branch: 'new-branch' });
    if (res.ok && !ui.draft.wtPath) ui.draft.wtPath = res.path;
    render();
  }

  let pathTimer = 0;
  function onBranchInput(event) {
    ui.draft.wtBranch = event.target.value;
    if (ui.modal && ui.modal.pathTouched) return;
    clearTimeout(pathTimer);
    pathTimer = setTimeout(async () => {
      const branch = ui.draft.wtBranch;
      if (!ui.modal || ui.modal.type !== 'worktree') return;
      const res = await call('worktrees.previewPath', { branch });
      if (res.ok && ui.modal && !ui.modal.pathTouched) {
        ui.draft.wtPath = res.path;
        render();
      }
    }, 200);
  }

  async function submitCreateWorktree() {
    const state = ui.modal;
    if (!state || state.submitting) return;
    state.submitting = true;
    state.error = null;
    render();
    const res = await call('worktrees.create', {
      branch: ui.draft.wtBranch || '',
      targetPath: ui.draft.wtPath || '',
      baseRef: ui.draft.wtBase || '',
    });
    if (!ui.modal || ui.modal !== state) return;
    state.submitting = false;
    if (!res.ok) {
      state.error = res.error;
      render();
      return;
    }
    ui.modal = null;
    toast(`已创建工作区：${res.worktree.branch}`, 'info');
    render();
  }

  async function startTerminal(worktreePath) {
    const res = await call('terminal.start', { worktreePath, cols: 80, rows: 24 });
    if (!res.ok) {
      showError(res.error);
      return;
    }
    ui.activeSession.set(worktreePath, res.session.id);
    render();
  }

  async function closeSession(session) {
    const res = await call('terminal.close', { id: session.id });
    if (!res.ok) showError(res.error);
  }

  async function restartSession(session) {
    if (session.kind === 'agent') {
      const task = (ui.data.tasks || []).find((item) =>
        (ui.data.handoffs || []).some((record) => record.sessionId === session.id && record.taskId === item.id)
      );
      if (task) {
        openHandoffModal(task);
        return;
      }
      toast('代理会话不能直接重启，请从任务里重新发起交接。', 'bad');
      return;
    }
    const res = await call('terminal.restart', { id: session.id });
    if (!res.ok) {
      showError(res.error);
      return;
    }
    ui.activeSession.set(res.session.worktreePath, res.session.id);
    render();
  }

  async function submitTaskForm() {
    const res = await call('task.create', {
      title: ui.draft.taskTitle || '',
      description: ui.draft.taskDescription || '',
      worktreePath: ui.draft.taskWorktree || '',
      status: ui.draft.taskStatus || 'todo',
    });
    if (!res.ok) {
      showError(res.error);
      return;
    }
    ui.taskForm = null;
    ui.selectedTaskId = res.task.id;
    ui.draft.taskTitle = '';
    ui.draft.taskDescription = '';
    render();
  }

  async function updateTask(id, patch) {
    const res = await call('task.update', { id, patch });
    if (!res.ok) showError(res.error);
  }

  async function removeTask(id) {
    const res = await call('task.remove', { id });
    if (!res.ok) {
      showError(res.error);
      return;
    }
    if (ui.selectedTaskId === id) ui.selectedTaskId = null;
    render();
  }

  async function openTerminalForTask(taskId) {
    const res = await call('task.openTerminal', { id: taskId });
    if (!res.ok) {
      showError(res.error);
      return;
    }
    ui.activeSession.set(res.worktreePath, res.session.id);
    render();
  }

  async function openHandoffModal(task) {
    let agents = (ui.data.agents || []).filter((agent) => agent.usable);
    if (!agents.length) {
      // 启动时的探测是异步的，这里再确认一次，避免把「还没探测完」当成「本机没有代理」。
      await refreshAgents();
      agents = (ui.data.agents || []).filter((agent) => agent.usable);
    }
    ui.modal = {
      type: 'handoff',
      taskId: task.id,
      agentId: agents.length ? agents[0].id : '',
      preview: null,
      error: null,
      submitting: false,
    };
    if (!agents.length) {
      ui.modal.error = {
        message: '本机没有检测到可用的编码代理。',
        detail: `已查找的命令：${(ui.data.agents || []).map((agent) => agent.command).join('、')}。终端和任务功能不受影响。`,
      };
      render();
      return;
    }
    render();
    const res = await call('handoff.preview', { taskId: task.id, agentId: ui.modal.agentId });
    if (!ui.modal || ui.modal.type !== 'handoff') return;
    if (res.ok) ui.modal.preview = res;
    else ui.modal.error = res.error;
    render();
  }

  async function submitHandoff() {
    const state = ui.modal;
    if (!state || state.submitting) return;
    state.submitting = true;
    render();
    const res = await call('handoff.start', {
      taskId: state.taskId,
      agentId: state.agentId,
      confirmed: true,
      cols: 80,
      rows: 24,
    });
    if (!ui.modal || ui.modal !== state) return;
    state.submitting = false;
    if (!res.ok) {
      state.error = res.error;
      render();
      return;
    }
    ui.modal = null;
    ui.activeSession.set(res.worktreePath, res.session.id);
    toast(`已在终端里启动 ${res.handoff.agentLabel}。任务文本由你自己粘贴并回车提交。`, 'info');
    render();
  }

  /* ---------------- 更新操作 ---------------- */

  async function checkUpdate() {
    ui.dismissedUpdate = '';
    const res = await call('update.check');
    if (!res.ok) {
      showError(res.error);
      return res;
    }
    const update = res.update;
    if (ui.data) {
      ui.data.update = update;
      render();
    }
    if (update.status === 'checking') return res;
    const tone = updateTone(update.status) === 'bad' ? 'bad' : 'info';
    const detail = update.detail ? `（${update.detail}）` : '';
    toast(`${update.message}${tone === 'bad' ? detail : ''}`, tone);
    return res;
  }

  async function openUpdateDownload(target) {
    const res = await call('update.open', { target });
    if (!res.ok) {
      showError(res.error);
      return res;
    }
    toast('已在浏览器里打开下载页面。', 'info');
    return res;
  }

  async function downloadUpdate() {
    const res = await call('update.download');
    if (!res.ok) showError(res.error);
    return res;
  }

  function dismissUpdate(version) {
    ui.dismissedUpdate = version;
    render();
  }

  async function openInstallModal() {
    ui.modal = { type: 'update-install', running: [], loading: true, error: null, submitting: false };
    render();
    const res = await call('update.installPreview');
    if (!ui.modal || ui.modal.type !== 'update-install') return;
    ui.modal.loading = false;
    if (res.ok) ui.modal.running = res.running || [];
    else ui.modal.error = res.error;
    render();
  }

  async function submitInstall() {
    const state = ui.modal;
    if (!state || state.submitting) return;
    state.submitting = true;
    state.error = null;
    render();
    const res = await call('update.install', { confirmed: true });
    if (!ui.modal || ui.modal !== state) return;
    state.submitting = false;
    if (!res.ok) {
      state.error = res.error;
      render();
      return;
    }
    ui.modal = null;
    render();
  }

  /* ---------------- 启动 ---------------- */

  function buildSkeleton() {
    const root = document.getElementById('app');
    clear(root);

    el.topbar = h('div', { class: 'topbar' });
    el.updateBanner = h('div', { class: 'update-banner' });
    el.sidebar = h('aside', { class: 'sidebar' });
    el.placeholder = h('div', { class: 'placeholder-slot' });
    el.wsHead = h('div', { class: 'ws-head' });
    el.tabs = h('div', { class: 'tabs' });
    el.termArea = h('div', { class: 'term-area' });
    el.termEmpty = h('div', { class: 'term-empty' });
    el.termFoot = h('div', { class: 'term-foot' });
    el.tasks = h('aside', { class: 'tasks' });
    el.toasts = h('div', { class: 'toasts' });
    el.modalRoot = h('div', {});

    el.termArea.appendChild(el.termEmpty);

    const center = h('main', { class: 'center' });
    center.appendChild(el.placeholder);
    center.appendChild(el.wsHead);
    center.appendChild(el.tabs);
    center.appendChild(el.termArea);
    center.appendChild(el.termFoot);

    const body = h('div', { class: 'body' });
    body.appendChild(el.sidebar);
    body.appendChild(center);
    body.appendChild(el.tasks);

    root.appendChild(el.topbar);
    root.appendChild(el.updateBanner);
    root.appendChild(body);

    // 提示条和弹层都挂在 body 上：它们不参与 #app 的布局，不会把主区域挤成内容高度。
    document.body.appendChild(el.toasts);
    document.body.appendChild(el.modalRoot);

    ns.terminals.attach(el.termArea, api);
  }

  async function start() {
    buildSkeleton();
    api.on('state:changed', (snapshot) => {
      ui.data = snapshot;
      render();
    });
    api.on('pty:data', (payload) => {
      ns.terminals.write(payload.id, payload.data);
    });
    api.on('pty:exit', () => {
      /* 状态快照会随后到达，这里不需要额外处理 */
    });

    const res = await call('state');
    if (res.ok) {
      ui.data = res.state;
      render();
      ns.terminals.fitActive();
    } else {
      toast('读取应用状态失败，请重启应用。', 'bad');
    }
  }

  ns.app = {
    onSessionClose: closeSession,
    onSessionRestart: restartSession,
    promptForSession,
    copyPrompt,
  };

  start();
})((window.Halyard = window.Halyard || {}));
