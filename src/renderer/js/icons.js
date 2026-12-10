/* 自绘线性图标：统一 16×16 视框、1.5 描边，颜色跟随 currentColor。 */
(function (ns) {
  'use strict';

  function svg(inner, className) {
    return (
      '<svg class="' +
      (className || 'icon') +
      '" viewBox="0 0 16 16" aria-hidden="true" focusable="false">' +
      inner +
      '</svg>'
    );
  }

  ns.icons = {
    folder: svg('<path d="M1.8 4.2h4.3l1.4 1.7h6.7v6.9H1.8z"/>'),
    branch:
      svg(
        '<circle cx="4.6" cy="3.6" r="1.6"/><circle cx="4.6" cy="12.4" r="1.6"/><circle cx="11.4" cy="6" r="1.6"/>' +
          '<path d="M4.6 5.2v5.6M11.4 7.6c0 2.3-2 3.3-4.3 3.7"/>'
      ),
    terminal:
      svg(
        '<rect x="1.6" y="2.6" width="12.8" height="10.8" rx="1.8"/>' +
          '<path d="M4.4 6.2l2 1.8-2 1.8M8.2 10.6h3.2"/>'
      ),
    plus: svg('<path d="M8 3.2v9.6M3.2 8h9.6"/>'),
    close: svg('<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/>'),
    refresh: svg('<path d="M13.1 8a5.1 5.1 0 1 1-1.7-3.8"/><path d="M13.3 2.6v2.7h-2.7"/>'),
    alert: svg('<path d="M8 2.4l6 10.8H2z"/><path d="M8 6.5v3.2M8 11.3v.2"/>'),
    check: svg('<path d="M3.2 8.4l3 3 6.4-6.8"/>'),
    trash: svg('<path d="M3 4.6h10M6.3 4.6V3.3h3.4v1.3M4.5 4.6l.6 8.1h5.8l.6-8.1"/>'),
    play: svg('<path d="M5.2 3.4l7 4.6-7 4.6z"/>'),
    send: svg('<path d="M8 13V3.6M4.2 7.3L8 3.4l3.8 3.9"/>'),
    chevron: svg('<path d="M6 3.6l4.4 4.4L6 12.4"/>'),
    clock: svg('<circle cx="8" cy="8" r="5.6"/><path d="M8 4.9V8l2.2 1.5"/>'),
    spark:
      svg('<path d="M8 2.2l1.5 3.9 3.9 1.5-3.9 1.5L8 13l-1.5-3.9L2.6 7.6l3.9-1.5z"/>'),
    info: svg('<circle cx="8" cy="8" r="5.6"/><path d="M8 7.3v3.5M8 5.2v.2"/>'),
    power: svg('<path d="M8 2.6v5.2M4.6 4.9a5 5 0 1 0 6.8 0"/>'),
    download: svg('<path d="M8 2.6v7.2M4.8 6.8L8 10l3.2-3.2M3.2 13h9.6"/>'),
    external: svg('<path d="M6.4 3.2H3.4v9.4h9.4V9.6M9.4 2.8h3.8v3.8M13.2 2.8L7.4 8.6"/>'),
  };

  ns.icon = function (name, className) {
    return ns.icons[name] || '';
  };
})((window.Halyard = window.Halyard || {}));
