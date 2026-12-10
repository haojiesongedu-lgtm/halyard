/* 终端视图：每个会话一个 xterm 实例，只在标签页显示时才 open/fit，
   隐藏期间收到的数据先缓存在内存里。 */
(function (ns) {
  'use strict';

  const { h } = ns;

  const THEME = {
    background: '#14161a',
    foreground: '#dde1e6',
    cursor: '#c9a468',
    cursorAccent: '#14161a',
    selectionBackground: '#333a45',
    black: '#1b1e23',
    red: '#e0766a',
    green: '#7dbb95',
    yellow: '#d9b36a',
    blue: '#7aa2d6',
    magenta: '#b98ad1',
    cyan: '#6fb7b3',
    white: '#c9ced6',
    brightBlack: '#6b7481',
    brightRed: '#ea8f84',
    brightGreen: '#93ccaa',
    brightYellow: '#e6c486',
    brightBlue: '#93b7e2',
    brightMagenta: '#cba3de',
    brightCyan: '#87c9c5',
    brightWhite: '#eef1f4',
  };

  const views = new Map();
  let host = null;
  let activeId = null;
  let api = null;
  let resizeObserver = null;
  let fitFrame = 0;

  function createView(session) {
    const term = new window.Terminal({
      fontFamily: "'SF Mono', 'JetBrains Mono', Menlo, monospace",
      fontSize: 12,
      lineHeight: 1.35,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      macOptionIsMeta: true,
      theme: THEME,
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);

    const view = {
      id: session.id,
      session,
      term,
      fit,
      opened: false,
      pending: [],
      hostEl: h('div', { class: 'term-host' }),
      bannerEl: h('div', { class: 'term-banner' }),
      paneEl: null,
    };

    view.paneEl = h('div', {
      class: 'term-pane',
      dataset: { session: session.id, state: session.state, active: 'false' },
    });
    view.paneEl.appendChild(view.bannerEl);
    view.paneEl.appendChild(view.hostEl);

    term.onData((data) => {
      if (api) api.invoke('terminal.write', { id: view.id, data });
    });
    term.onResize((size) => {
      if (api) api.invoke('terminal.resize', { id: view.id, cols: size.cols, rows: size.rows });
    });

    views.set(view.id, view);
    return view;
  }

  function openIfNeeded(view) {
    if (view.opened) return;
    view.term.open(view.hostEl);
    view.opened = true;
    if (view.pending.length) {
      for (const chunk of view.pending) view.term.write(chunk);
      view.pending = [];
    }
  }

  function fitView(view) {
    if (!view || !view.opened) return;
    if (!view.paneEl.isConnected) return;
    const rect = view.hostEl.getBoundingClientRect();
    if (rect.width < 20 || rect.height < 20) return;
    try {
      view.fit.fit();
    } catch (err) {
      /* 容器尺寸异常时跳过，下一次 resize 再试 */
    }
  }

  function fitActiveNow() {
    fitView(views.get(activeId));
  }

  function scheduleFit() {
    if (fitFrame) cancelAnimationFrame(fitFrame);
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0;
      fitActiveNow();
    });
  }

  function describeExit(session) {
    const parts = [];
    if (session.exitReason) parts.push(session.exitReason);
    if (session.exitedAt) parts.push(ns.formatTime(session.exitedAt));
    return parts.join(' · ') || '会话已结束';
  }

  function renderBanner(view) {
    const session = view.session;
    ns.clear(view.bannerEl);
    view.bannerEl.dataset.mode = 'none';
    if (session.state === 'exited') {
      view.bannerEl.dataset.mode = 'exited';
      view.bannerEl.appendChild(
        h('span', { class: 'grow' }, h('strong', { text: '会话已退出' }), ' ', describeExit(session), '，下面的内容已停止更新。')
      );
      view.bannerEl.appendChild(
        h('button', {
          class: 'btn btn-outline',
          text: session.kind === 'agent' ? '重新交接' : '重新启动',
          onclick: () => ns.app.onSessionRestart(session),
        })
      );
      view.bannerEl.appendChild(
        h('button', {
          class: 'btn',
          text: '关闭标签',
          onclick: () => ns.app.onSessionClose(session),
        })
      );
      return;
    }
    if (session.kind !== 'agent') return;
    const prompt = ns.app.promptForSession(session.id);
    if (!prompt) return;
    view.bannerEl.dataset.mode = 'agent';
    view.bannerEl.appendChild(
      h(
        'span',
        { class: 'grow' },
        h('strong', { text: '代理已启动' }),
        ' 应用不会往终端里写任何内容，任务文本由你自己粘贴并回车提交。'
      )
    );
    view.bannerEl.appendChild(
      h('button', {
        class: 'btn btn-outline',
        text: '复制任务文本',
        onclick: () => ns.app.copyPrompt(prompt),
      })
    );
  }

  function setActive(id) {
    activeId = id;
    for (const view of views.values()) {
      const isActive = view.id === id;
      view.paneEl.dataset.active = isActive ? 'true' : 'false';
      if (isActive) {
        openIfNeeded(view);
        fitActiveNow();
        scheduleFit();
      }
    }
  }

  function sync(sessions, nextActiveId) {
    const alive = new Set(sessions.map((session) => session.id));
    for (const [id, view] of Array.from(views.entries())) {
      if (alive.has(id)) continue;
      if (view.opened) view.term.dispose();
      if (view.paneEl.isConnected) view.paneEl.remove();
      views.delete(id);
    }
    for (const session of sessions) {
      let view = views.get(session.id);
      if (!view) {
        view = createView(session);
        if (host) host.appendChild(view.paneEl);
      }
      view.session = session;
      view.paneEl.dataset.state = session.state;
      renderBanner(view);
    }
    setActive(nextActiveId);
  }

  function write(id, data) {
    const view = views.get(id);
    if (!view) return;
    if (!view.opened) {
      view.pending.push(data);
      return;
    }
    view.term.write(data);
  }

  function attach(containerEl, bridge) {
    host = containerEl;
    api = bridge;
    if (resizeObserver) resizeObserver.disconnect();
    // 直接在回调里 fit，不经过 requestAnimationFrame：窗口在后台时 rAF 会被节流。
    resizeObserver = new ResizeObserver(() => fitActiveNow());
    resizeObserver.observe(host);
    window.addEventListener('resize', fitActiveNow);
  }

  function fitActive() {
    scheduleFit();
  }

  function getView(id) {
    return views.get(id) || null;
  }

  function bufferText(id, maxLines) {
    const view = views.get(id);
    if (!view || !view.opened) return '';
    const buffer = view.term.buffer.active;
    const lines = [];
    const start = Math.max(0, buffer.length - (maxLines || 200));
    for (let i = start; i < buffer.length; i += 1) {
      const line = buffer.getLine(i);
      if (line) lines.push(line.translateToString(true));
    }
    return lines.join('\n');
  }

  ns.terminals = {
    attach,
    sync,
    write,
    fitActive,
    getView,
    bufferText,
    views,
  };
})((window.Halyard = window.Halyard || {}));
