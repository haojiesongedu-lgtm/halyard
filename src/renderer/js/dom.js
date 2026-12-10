/* 极小的 DOM 辅助：h() 建节点，icon() 建图标，格式化时间与路径。 */
(function (ns) {
  'use strict';

  function appendChild(el, child) {
    if (child === null || child === undefined || child === false) return;
    if (Array.isArray(child)) {
      for (const item of child) appendChild(el, item);
      return;
    }
    if (child instanceof Node) {
      el.appendChild(child);
      return;
    }
    el.appendChild(document.createTextNode(String(child)));
  }

  function h(tag, props) {
    const el = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const value = props[key];
        if (value === null || value === undefined || value === false) continue;
        if (key === 'class') el.className = value;
        else if (key === 'text') el.textContent = value;
        else if (key === 'dataset') Object.assign(el.dataset, value);
        else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
        else if (key.startsWith('on') && typeof value === 'function') {
          el.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (key.startsWith('aria-') || key.startsWith('data-') || key === 'role' || key === 'for') {
          el.setAttribute(key, value === true ? '' : value);
        } else if (key in el && typeof value !== 'object') {
          el[key] = value;
        } else {
          el.setAttribute(key, value === true ? '' : value);
        }
      }
    }
    for (let i = 2; i < arguments.length; i += 1) appendChild(el, arguments[i]);
    return el;
  }

  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
  }

  function icon(name, className) {
    const tpl = document.createElement('template');
    tpl.innerHTML = ns.icon(name, className);
    return tpl.content.firstChild;
  }

  function pad(value) {
    return String(value).padStart(2, '0');
  }

  function formatTime(ts) {
    if (!ts) return '—';
    const date = new Date(Number(ts));
    const now = new Date();
    const sameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    if (sameDay) return clock;
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
  }

  function shortPath(value, home) {
    const text = String(value || '');
    if (home && text.startsWith(home)) return `~${text.slice(home.length)}`;
    return text;
  }

  function baseName(value) {
    const text = String(value || '').replace(/\/+$/, '');
    const index = text.lastIndexOf('/');
    return index === -1 ? text : text.slice(index + 1);
  }

  ns.h = h;
  ns.clear = clear;
  ns.iconEl = icon;
  ns.formatTime = formatTime;
  ns.shortPath = shortPath;
  ns.baseName = baseName;
})((window.Halyard = window.Halyard || {}));
