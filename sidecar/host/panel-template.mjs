import crypto from 'node:crypto';

export const PANEL_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";

export const PANEL_THEMES = {
  mocha: {
    base: '#1e1e2e',
    mantle: '#181825',
    crust: '#11111b',
    surface0: '#313244',
    surface1: '#45475a',
    surface2: '#585b70',
    text: '#cdd6f4',
    subtext1: '#bac2de',
    subtext0: '#a6adc8',
    overlay0: '#6c7086',
    mauve: '#cba6f7',
    blue: '#89b4fa',
    red: '#f38ba8',
    green: '#a6e3a1',
    yellow: '#f9e2af',
    peach: '#fab387',
  },
  latte: {
    base: '#eff1f5',
    mantle: '#e6e9ef',
    crust: '#dce0e8',
    surface0: '#ccd0da',
    surface1: '#bcc0cc',
    surface2: '#acb0be',
    text: '#4c4f69',
    subtext1: '#5c5f77',
    subtext0: '#6c6f85',
    overlay0: '#9ca0b0',
    mauve: '#8839ef',
    blue: '#1e66f5',
    red: '#d20f39',
    green: '#40a02b',
    yellow: '#df8e1d',
    peach: '#fe640b',
  },
};

function safeJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function themeStyle() {
  const vars = (theme) =>
    Object.entries(theme)
      .map(([key, value]) => `--ctp-${key}:${value};`)
      .join('');
  return `:root,:root[data-theme='mocha']{${vars(PANEL_THEMES.mocha)}}:root[data-theme='latte']{${vars(PANEL_THEMES.latte)}}html,body{caret-color:transparent;}#sparkel-viewport.sparkel-panning,#sparkel-viewport.sparkel-panning *{user-select:none !important;-webkit-user-select:none !important;cursor:grabbing !important;}`;
}

const BRIDGE_SCRIPT = `(function () {
  'use strict';
  var BOOT = "__BOOT__";
  var THEMES = "__THEMES__";
  var NONCE = "__NONCE__";
  function applyTheme(theme) {
    var t = theme === 'latte' ? 'latte' : 'mocha';
    var vars = THEMES[t];
    if (document.documentElement) document.documentElement.dataset.theme = t;
    for (var k in vars) {
      if (document.documentElement && document.documentElement.style) {
        document.documentElement.style.setProperty('--ctp-' + k, vars[k]);
      }
    }
    if (window.ss) window.ss.theme = t;
  }
  function parentTarget() {
    return window.parent && window.parent !== window ? window.parent : window;
  }
  // Host channel: the parent gets a private MessagePort capability at boot; window messages after
  // that are ignored by the host, so a navigating document's nonce cannot authorize a foreign page.
  var channel = new MessageChannel();
  var hostPort = channel.port1;
  var post = function () {};
  var navSent = false;
  var navMsg = { v: 1, ns: 'ss', nonce: NONCE, type: 'navigating', payload: {} };
  function notifyNavigating() {
    if (navSent) return;
    navSent = true;
    try { hostPort.postMessage(navMsg); } catch (e) {}
    try { parentTarget().postMessage(navMsg, '*'); } catch (e) {}
  }
  // Registered before any panel script runs, so panel code cannot remove the listeners.
  window.addEventListener('beforeunload', notifyNavigating, true);
  window.addEventListener('pagehide', notifyNavigating, true);
  try {
    parentTarget().postMessage(
      { v: 1, ns: 'ss', nonce: NONCE, type: 'boot', payload: {} },
      '*',
      [channel.port2]
    );
  } catch (e) {}
  post = function (msg) {
    try { hostPort.postMessage(msg); } catch (e) {}
  };
  function bridgeMsg(type, payload, id) {
    var m = { v: 1, ns: 'ss', nonce: NONCE, type: type, payload: payload === undefined ? {} : payload };
    if (id !== undefined && id !== null) m.id = id;
    return m;
  }
  var pendingFetches = {};
  var fetchSeq = 0;
  function fetchError(err) {
    var code = err && err.code ? String(err.code) : 'E_FETCH';
    var message = err && err.message ? String(err.message) : String(err || code);
    var e = new Error(message);
    e.code = code;
    return e;
  }
  function externalFetch(url) {
    return new Promise(function (resolve, reject) {
      var id = 'fetch_' + (++fetchSeq) + '_' + Date.now();
      pendingFetches[id] = { resolve: resolve, reject: reject };
      post(bridgeMsg('fetch', { url: String(url) }, id));
    });
  }
  function settleFetch(data) {
    var p = data.payload || {};
    var id = data.id || (p && p.id);
    var pending = id ? pendingFetches[id] : null;
    if (!pending) return;
    delete pendingFetches[id];
    if (p.ok === true) {
      pending.resolve({ status: p.status, mime: p.mime, base64: p.base64, final_url: p.final_url });
    } else {
      pending.reject(fetchError(p.error));
    }
  }
  window.ss = {
    theme: BOOT.theme,
    post: function (type, payload, id) { post(bridgeMsg(type, payload, id)); },
    ready: function () { post(bridgeMsg('ready', {})); },
    state: function (state) { post(bridgeMsg('state', { state: state })); },
    event: function (kind, data) {
      post(bridgeMsg('event', { kind: kind, data: data === undefined ? {} : data }));
    },
    error: function (message, stack) {
      post(bridgeMsg('error', { message: String(message), stack: stack ? String(stack) : undefined }));
    },
    getState: null,
    onInit: null,
    onTheme: null
  };
  // Auto-capture panel failures for the host before panel code runs; local throttle/dedupe keeps a
  // throwing loop from flooding the host bridge rate limit (50/s).
  var AUTO_ERROR_LIMIT = 5;
  var AUTO_ERROR_WINDOW_MS = 1000;
  var AUTO_ERROR_DEDUPE_MS = 2000;
  var autoErrorTimes = [];
  var autoErrorSeen = {};
  function truncateText(value, max) {
    var text = '';
    try { text = value === undefined || value === null ? '' : String(value); } catch (e) { text = ''; }
    return text.length > max ? text.slice(0, max) : text;
  }
  function safeStringify(value) {
    try {
      if (typeof value === 'string') return value;
      if (value instanceof Error) return value.message ? String(value.message) : String(value.name || 'Error');
      if (value === undefined) return 'undefined';
      if (value !== null && typeof value === 'object') return JSON.stringify(value);
      return String(value);
    } catch (e) {
      return '[unserializable]';
    }
  }
  function reportAutoError(kind, fields) {
    try {
      var now = Date.now();
      var message = truncateText(fields && fields.message, 500) || '(no message)';
      var key = kind + '|' + message;
      var last = autoErrorSeen[key];
      if (last !== undefined && now - last < AUTO_ERROR_DEDUPE_MS) return;
      var kept = [];
      for (var i = 0; i < autoErrorTimes.length; i++) {
        if (now - autoErrorTimes[i] < AUTO_ERROR_WINDOW_MS) kept.push(autoErrorTimes[i]);
      }
      autoErrorTimes = kept;
      if (kept.length >= AUTO_ERROR_LIMIT) return;
      var keys = Object.keys(autoErrorSeen);
      if (keys.length > 100) {
        for (var j = 0; j < keys.length; j++) {
          if (now - autoErrorSeen[keys[j]] >= AUTO_ERROR_DEDUPE_MS) delete autoErrorSeen[keys[j]];
        }
      }
      kept.push(now);
      autoErrorSeen[key] = now;
      var payload = { auto: true, kind: kind, message: message };
      if (fields && fields.stack) payload.stack = truncateText(fields.stack, 1500);
      if (fields && fields.source) payload.source = truncateText(fields.source, 200);
      if (fields && typeof fields.lineno === 'number') payload.lineno = fields.lineno;
      if (fields && typeof fields.colno === 'number') payload.colno = fields.colno;
      if (fields && fields.reason !== undefined) payload.reason = truncateText(fields.reason, 500);
      if (fields && fields.violatedDirective !== undefined) payload.violatedDirective = truncateText(fields.violatedDirective, 120);
      if (fields && fields.effectiveDirective !== undefined) payload.effectiveDirective = truncateText(fields.effectiveDirective, 120);
      if (fields && fields.blockedURI !== undefined) payload.blockedURI = truncateText(fields.blockedURI, 300);
      if (fields && fields.sourceFile !== undefined) payload.sourceFile = truncateText(fields.sourceFile, 200);
      if (fields && typeof fields.lineNumber === 'number') payload.lineNumber = fields.lineNumber;
      if (fields && typeof fields.columnNumber === 'number') payload.columnNumber = fields.columnNumber;
      post(bridgeMsg('error', payload));
    } catch (e) {}
  }
  window.addEventListener('error', function (ev) {
    try {
      if (ev && ev.target && ev.target !== window) return;
      var err = ev && ev.error;
      var message = (ev && ev.message) || (err && err.message) || safeStringify(err) || 'Uncaught error';
      reportAutoError('error', {
        message: message,
        stack: err && err.stack ? err.stack : '',
        source: (ev && ev.filename) || '',
        lineno: ev && typeof ev.lineno === 'number' ? ev.lineno : undefined,
        colno: ev && typeof ev.colno === 'number' ? ev.colno : undefined
      });
    } catch (e) {}
  }, true);
  window.addEventListener('unhandledrejection', function (ev) {
    try {
      var reason = ev ? ev.reason : undefined;
      var message = '';
      var stack = '';
      if (reason && typeof reason === 'object' && reason.message) {
        message = String(reason.message);
        stack = reason.stack || '';
      } else {
        message = safeStringify(reason);
      }
      reportAutoError('unhandledrejection', {
        message: message,
        stack: stack,
        reason: safeStringify(reason)
      });
    } catch (e) {}
  }, true);
  var originalConsoleError =
    typeof console !== 'undefined' && typeof console.error === 'function' ? console.error.bind(console) : null;
  if (typeof console !== 'undefined') {
    console.error = function () {
      var message = '';
      try {
        var parts = [];
        for (var i = 0; i < arguments.length; i++) parts.push(safeStringify(arguments[i]));
        message = parts.join(' ');
      } catch (e) {}
      if (originalConsoleError) {
        try { originalConsoleError.apply(console, arguments); } catch (e) {}
      }
      reportAutoError('console.error', { message: message });
    };
  }
  document.addEventListener('securitypolicyviolation', function (ev) {
    try {
      if (!ev) return;
      var directive = String(ev.effectiveDirective || ev.violatedDirective || '');
      var blocked = String(ev.blockedURI || 'inline');
      reportAutoError('csp', {
        message: directive + ' blocked ' + blocked,
        violatedDirective: ev.violatedDirective,
        effectiveDirective: directive,
        blockedURI: blocked,
        sourceFile: ev.sourceFile || ev.documentURI || '',
        lineNumber: typeof ev.lineNumber === 'number' ? ev.lineNumber : undefined,
        columnNumber: typeof ev.columnNumber === 'number' ? ev.columnNumber : undefined
      });
    } catch (e) {}
  });
  var MIN_SCALE = 0.1;
  var MAX_SCALE = 8;
  var worldView = { x: 0, y: 0, scale: 1 };
  function clampScale(value) {
    return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
  }
  function isFiniteNumber(value) {
    return typeof value === 'number' && isFinite(value);
  }
  function worldElement() { return document.getElementById('sparkel-world'); }
  function viewportElement() { return document.getElementById('sparkel-viewport'); }
  function applyView() {
    var el = worldElement();
    if (!el || !el.style) return;
    el.style.transform = 'translate(' + worldView.x + 'px,' + worldView.y + 'px) scale(' + worldView.scale + ')';
  }
  function getView() {
    return { x: worldView.x, y: worldView.y, scale: worldView.scale };
  }
  function setView(next) {
    if (next && typeof next === 'object') {
      if (isFiniteNumber(next.x)) worldView.x = next.x;
      if (isFiniteNumber(next.y)) worldView.y = next.y;
      if (isFiniteNumber(next.scale)) worldView.scale = clampScale(next.scale);
    }
    applyView();
    return getView();
  }
  function resetView() {
    return setView({ x: 0, y: 0, scale: 1 });
  }
  function viewportSize() {
    var vp = viewportElement();
    return {
      width: (vp && vp.clientWidth) || window.innerWidth || 0,
      height: (vp && vp.clientHeight) || window.innerHeight || 0
    };
  }
  function centerOn(wx, wy) {
    if (isFiniteNumber(wx) && isFiniteNumber(wy)) {
      var size = viewportSize();
      worldView.x = size.width / 2 - wx * worldView.scale;
      worldView.y = size.height / 2 - wy * worldView.scale;
      applyView();
    }
    return getView();
  }
  function screenToWorld(sx, sy) {
    return {
      x: (Number(sx) - worldView.x) / worldView.scale,
      y: (Number(sy) - worldView.y) / worldView.scale
    };
  }
  function worldToScreen(wx, wy) {
    return {
      x: Number(wx) * worldView.scale + worldView.x,
      y: Number(wy) * worldView.scale + worldView.y
    };
  }
  var INTERACTIVE_SELECTOR = 'a,button,input,select,textarea,label,summary,option,[contenteditable],[role="button"],[role="link"],[role="checkbox"],[role="radio"],[role="switch"],[role="tab"],[role="menuitem"],[data-sparkel-interactive]';
  var panState = null;
  var suppressClick = false;
  function isInteractiveTarget(target) {
    var el = target && target.nodeType === 1 ? target : target && target.parentElement;
    if (!el || typeof el.closest !== 'function') return false;
    return Boolean(el.closest(INTERACTIVE_SELECTOR));
  }
  function endPan(ev) {
    if (!panState) return;
    if (ev && typeof ev.pointerId === 'number' && ev.pointerId !== panState.id) return;
    var vp = viewportElement();
    if (vp) {
      vp.classList.remove('sparkel-panning');
      if (panState.id !== null && vp.hasPointerCapture && vp.hasPointerCapture(panState.id)) {
        try { vp.releasePointerCapture(panState.id); } catch (e) {}
      }
    }
    if (panState.moved) {
      setTimeout(function () { suppressClick = false; }, 0);
    }
    panState = null;
  }
  function onPointerDown(ev) {
    if (ev.button !== 0) return;
    if (isInteractiveTarget(ev.target)) return;
    suppressClick = false;
    ev.preventDefault();
    panState = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, moved: false };
    var vp = viewportElement();
    if (vp) {
      vp.classList.add('sparkel-panning');
      try { vp.setPointerCapture(ev.pointerId); } catch (e) {}
    }
  }
  function onPointerMove(ev) {
    if (!panState || ev.pointerId !== panState.id) return;
    if ((ev.buttons & 1) === 0) {
      endPan(ev);
      return;
    }
    var dx = ev.clientX - panState.x;
    var dy = ev.clientY - panState.y;
    if (dx === 0 && dy === 0) return;
    panState.x = ev.clientX;
    panState.y = ev.clientY;
    panState.moved = true;
    suppressClick = true;
    worldView.x += dx;
    worldView.y += dy;
    applyView();
  }
  function onPointerLeave(ev) {
    if (panState && ev && ev.pointerId === panState.id) endPan(ev);
  }
  function zoomAt(sx, sy, nextScale) {
    var scale = clampScale(nextScale);
    var wx = (sx - worldView.x) / worldView.scale;
    var wy = (sy - worldView.y) / worldView.scale;
    worldView.scale = scale;
    worldView.x = sx - wx * scale;
    worldView.y = sy - wy * scale;
    applyView();
  }
  function onWheel(ev) {
    ev.preventDefault();
    var dy = ev.deltaY || 0;
    if (ev.deltaMode === 1) dy *= 16;
    else if (ev.deltaMode === 2) dy *= (window.innerHeight || 800);
    if (dy === 0) return;
    zoomAt(ev.clientX, ev.clientY, worldView.scale * Math.exp(-dy * 0.0015));
  }
  function onContextMenu(ev) {
    if (panState) ev.preventDefault();
  }
  function onClickCapture(ev) {
    if (!suppressClick) return;
    suppressClick = false;
    ev.preventDefault();
    ev.stopPropagation();
  }
  function initCanvas() {
    applyView();
    var vp = viewportElement();
    if (!vp || vp.__sparkelCanvasBound) return;
    vp.__sparkelCanvasBound = true;
    vp.addEventListener('pointerdown', onPointerDown, false);
    vp.addEventListener('pointermove', onPointerMove, false);
    vp.addEventListener('pointerup', endPan, false);
    vp.addEventListener('pointercancel', endPan, false);
    vp.addEventListener('lostpointercapture', endPan, false);
    vp.addEventListener('pointerleave', onPointerLeave, false);
    vp.addEventListener('wheel', onWheel, { passive: false });
    vp.addEventListener('contextmenu', onContextMenu, false);
    vp.addEventListener('click', onClickCapture, true);
    window.addEventListener('blur', function () { endPan(null); }, false);
  }
  window.sparkel = {
    fetch: function (url) { return externalFetch(url); },
    fetchDataUrl: function (url) {
      return externalFetch(url).then(function (r) {
        return 'data:' + (r.mime || 'application/octet-stream') + ';base64,' + r.base64;
      });
    },
    canvas: {
      getView: getView,
      setView: setView,
      resetView: resetView,
      centerOn: centerOn,
      screenToWorld: screenToWorld,
      worldToScreen: worldToScreen,
      MIN_SCALE: MIN_SCALE,
      MAX_SCALE: MAX_SCALE
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initCanvas);
  } else {
    initCanvas();
  }
  function visibleColor(c) {
    return c && c !== 'transparent' && c !== 'rgba(0, 0, 0, 0)' ? c : null;
  }
  function gradientColors(bg) {
    if (!bg || bg.indexOf('gradient') < 0) return null;
    var found = bg.match(/rgba?\\([^)]*\\)|#[0-9a-fA-F]{3,8}/g);
    return found && found.length >= 2 ? found : null;
  }
  function paintBox(ctx, cs, r) {
    var grad = gradientColors(cs.backgroundImage);
    if (grad) {
      var g = ctx.createLinearGradient(r.left, r.top, r.right, r.bottom);
      for (var i = 0; i < grad.length; i++) {
        try { g.addColorStop(i / (grad.length - 1), grad[i]); } catch (e) {}
      }
      ctx.fillStyle = g;
      ctx.fillRect(r.left, r.top, r.width, r.height);
    } else {
      var bg = visibleColor(cs.backgroundColor);
      if (bg) {
        ctx.fillStyle = bg;
        ctx.fillRect(r.left, r.top, r.width, r.height);
      }
    }
    var bw = parseFloat(cs.borderTopWidth) || 0;
    if (bw > 0) {
      var bc = visibleColor(cs.borderTopColor);
      if (bc) {
        ctx.strokeStyle = bc;
        ctx.lineWidth = bw;
        ctx.strokeRect(r.left + bw / 2, r.top + bw / 2, Math.max(0, r.width - bw), Math.max(0, r.height - bw));
      }
    }
  }
  function drawWords(ctx, node, cs, box) {
    var text = node.nodeValue || '';
    var re = /\\S+/g;
    var m;
    while ((m = re.exec(text))) {
      var range = document.createRange();
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      var rr = range.getBoundingClientRect();
      if (rr.width <= 0 || rr.height <= 0) continue;
      if (rr.right < box.left || rr.bottom < box.top || rr.left > box.right || rr.top > box.bottom) continue;
      ctx.font = cs.font;
      ctx.fillStyle = cs.color;
      ctx.textBaseline = 'middle';
      ctx.fillText(m[0], rr.left, rr.top + rr.height / 2);
    }
  }
  function drawElement(ctx, el, box) {
    if (!el || el.nodeType !== 1) return;
    var tag = el.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'META' || tag === 'LINK') return;
    var cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return;
    var r = el.getBoundingClientRect();
    var hasBox = r.width > 0 && r.height > 0;
    var out = !hasBox || r.bottom < box.top || r.right < box.left || r.top > box.bottom || r.left > box.right;
    if (out) {
      // Visible-overflow containers may hold out-of-flow children outside their own box; recurse into them.
      var mayOverflow =
        tag === 'BODY' || tag === 'HTML' ||
        (el.firstElementChild !== null && cs.overflowX === 'visible' && cs.overflowY === 'visible');
      if (!mayOverflow) return;
    } else {
      paintBox(ctx, cs, r);
    }
    if (tag === 'CANVAS') {
      if (!out) try { ctx.drawImage(el, r.left, r.top, r.width, r.height); } catch (e) {}
      return;
    }
    if (tag === 'IMG') {
      if (!out && el.complete && el.naturalWidth > 0) {
        try { ctx.drawImage(el, r.left, r.top, r.width, r.height); } catch (e) {}
      }
      return;
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (out) return;
      var val;
      if (tag === 'SELECT') {
        val = el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent : '';
      } else if (el.type === 'checkbox' || el.type === 'radio') {
        val = '';
      } else {
        val = el.value;
      }
      ctx.font = cs.font;
      ctx.fillStyle = cs.color;
      ctx.textBaseline = 'middle';
      ctx.fillText(String(val || el.placeholder || ''), r.left + (parseFloat(cs.paddingLeft) || 2), r.top + r.height / 2);
      return;
    }
    var child = el.firstChild;
    while (child) {
      if (child.nodeType === 3) drawWords(ctx, child, cs, box);
      else if (child.nodeType === 1) drawElement(ctx, child, box);
      child = child.nextSibling;
    }
  }
  function captureDiagnostics(ctx, canvas, bgPixel) {
    try {
      var elements = document.querySelectorAll('*').length;
      var text = document.body && typeof document.body.innerText === 'string' ? document.body.innerText : '';
      var img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      var data = img.data;
      var grid = 32;
      var diff = 0;
      var total = 0;
      for (var gy = 0; gy < grid; gy++) {
        var py = Math.min(canvas.height - 1, Math.floor(((gy + 0.5) * canvas.height) / grid));
        for (var gx = 0; gx < grid; gx++) {
          var px = Math.min(canvas.width - 1, Math.floor(((gx + 0.5) * canvas.width) / grid));
          var i = (py * canvas.width + px) * 4;
          total++;
          if (
            Math.abs(data[i] - bgPixel[0]) > 8 ||
            Math.abs(data[i + 1] - bgPixel[1]) > 8 ||
            Math.abs(data[i + 2] - bgPixel[2]) > 8 ||
            Math.abs(data[i + 3] - bgPixel[3]) > 8
          ) diff++;
        }
      }
      return {
        element_count: Math.min(elements, 100000),
        text_length: Math.min(text.length, 1000000),
        non_background_ratio: Math.round((diff / total) * 10000) / 10000
      };
    } catch (e) {
      return null;
    }
  }
  function rasterize() {
    return new Promise(function (resolve, reject) {
      var world = worldElement();
      var savedTransform = null;
      try {
        var vw = Math.max(1, Math.min(Math.round(window.innerWidth || 1280), 1280));
        var vh = Math.max(1, Math.round(window.innerHeight || 800));
        var scale = worldView.scale;
        var ox = worldView.x;
        var oy = worldView.y;
        if (!world) {
          scale = 1;
          ox = 0;
          oy = 0;
        }
        if (world) {
          savedTransform = world.style.transform;
          world.style.transform = 'none';
        }
        var box = {
          left: (0 - ox) / scale,
          top: (0 - oy) / scale,
          right: (vw - ox) / scale,
          bottom: (vh - oy) / scale
        };
        var canvas = document.createElement('canvas');
        canvas.width = vw;
        canvas.height = vh;
        var ctx = canvas.getContext('2d');
        var rootStyle = window.getComputedStyle(document.documentElement);
        var bodyStyle = document.body ? window.getComputedStyle(document.body) : rootStyle;
        var bg = visibleColor(bodyStyle.backgroundColor) || visibleColor(rootStyle.backgroundColor) || '#ffffff';
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, vw, vh);
        var bgPixel = ctx.getImageData(0, 0, 1, 1).data;
        ctx.save();
        ctx.setTransform(scale, 0, 0, scale, ox, oy);
        var root = world || document.body;
        if (root) drawElement(ctx, root, box);
        ctx.restore();
        if (world && document.body) {
          var screenBox = { left: 0, top: 0, right: vw, bottom: vh };
          var bodyKids = document.body.children;
          for (var k = 0; k < bodyKids.length; k++) {
            if (bodyKids[k].id !== 'sparkel-viewport') drawElement(ctx, bodyKids[k], screenBox);
          }
        }
        var diagnostics = captureDiagnostics(ctx, canvas, bgPixel);
        var dataUrl = canvas.toDataURL('image/png');
        var result = {
          png_base64: dataUrl.slice(dataUrl.indexOf(',') + 1),
          width: vw,
          height: vh,
          view: { x: ox, y: oy, scale: scale }
        };
        if (diagnostics) result.diagnostics = diagnostics;
        resolve(result);
      } catch (e) {
        reject(e);
      } finally {
        if (world && savedTransform !== null) world.style.transform = savedTransform;
      }
    });
  }
  hostPort.onmessage = function (ev) {
    var data = ev.data;
    if (!data || data.v !== 1 || data.ns !== 'ss') return;
    // Keep the document-visible message event shape for panel code that listens on its own window.
    try { window.postMessage(data, '*'); } catch (e) {}
    if (data.type === 'fetch.reply') {
      settleFetch(data);
    } else if (data.type === 'init') {
      var p = data.payload || {};
      if (p.theme) applyTheme(p.theme);
      window.ss.lastInit = p;
      window.ss.data = p.data === undefined ? null : p.data;
      if (typeof window.ss.onInit === 'function') {
        try { window.ss.onInit(p); } catch (e) { window.ss.error(e && e.message || e, e && e.stack); }
      }
    } else if (data.type === 'theme.change') {
      applyTheme(data.payload && data.payload.theme);
      if (typeof window.ss.onTheme === 'function') {
        try { window.ss.onTheme(window.ss.theme); } catch (e) { window.ss.error(e && e.message || e, e && e.stack); }
      }
    } else if (data.type === 'state.request') {
      if (typeof window.ss.getState === 'function') {
        try { window.ss.state(window.ss.getState()); } catch (e) { window.ss.error(e && e.message || e, e && e.stack); }
      }
    } else if (data.type === 'capture') {
      var id = data.id || (data.payload && data.payload.id);
      rasterize().then(function (r) {
        post({
          v: 1,
          ns: 'ss',
          nonce: NONCE,
          type: 'capture.reply',
          id: id,
          payload: {
            id: id,
            mime: 'image/png',
            png_base64: r.png_base64,
            width: r.width,
            height: r.height,
            view: r.view,
            diagnostics: r.diagnostics
          }
        });
      }).catch(function (e) {
        post({ v: 1, ns: 'ss', nonce: NONCE, type: 'capture.reply', id: id, payload: { id: id, error: String(e && e.message || e) } });
      });
    }
  };
  applyTheme(BOOT.theme);
  var announce = function () { window.ss.ready(); };
  if (document.readyState === 'complete') setTimeout(announce, 0);
  else window.addEventListener('load', function () { setTimeout(announce, 0); });
})();`;

const DOCTYPE_RE = /^\uFEFF?\s*<!doctype[^>]*>/i;
const RAW_TEXT_TAGS = new Set(['script', 'style', 'textarea', 'title', 'noscript']);

const VIEWPORT_OPEN =
  '<div id="sparkel-viewport" style="position:fixed;left:0;top:0;right:0;bottom:0;overflow:hidden;">';
const WORLD_OPEN =
  '<div id="sparkel-world" style="position:absolute;left:0;top:0;width:100vw;transform-origin:0 0;transform:translate(0px,0px) scale(1);overflow:visible;">';

function readTagName(html, start) {
  let i = start;
  while (i < html.length && /[A-Za-z0-9:-]/.test(html[i])) i += 1;
  return { name: html.slice(start, i), end: i };
}

function findTagEnd(html, start) {
  let quote = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i + 1;
    }
  }
  return html.length;
}

function findRawTextClose(html, from, name) {
  const re = new RegExp(`</${name}(?=[\\s/>])`, 'ig');
  re.lastIndex = from;
  const match = re.exec(html);
  if (!match) return { start: html.length, end: html.length };
  return { start: match.index, end: findTagEnd(html, match.index + 2) };
}

/** Locate real HTML body tags, skipping comments, tag attributes and raw-text elements. */
function findBodyTags(html) {
  let i = 0;
  let openEnd = null;
  let closeStart = null;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt + 9);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const next = html[lt + 1];
    if (next === '!' || next === '?') {
      i = findTagEnd(html, lt + 2);
      continue;
    }
    if (next === '/') {
      if (/[A-Za-z]/.test(html[lt + 2] ?? '')) {
        const tag = readTagName(html, lt + 2);
        const end = findTagEnd(html, tag.end);
        if (openEnd !== null && closeStart === null && tag.name.toLowerCase() === 'body') {
          closeStart = lt;
        }
        i = end;
        continue;
      }
      i = lt + 2;
      continue;
    }
    if (/[A-Za-z]/.test(next ?? '')) {
      const tag = readTagName(html, lt + 1);
      const name = tag.name.toLowerCase();
      const end = findTagEnd(html, tag.end);
      if (name === 'body' && openEnd === null) openEnd = end;
      i = end;
      if (RAW_TEXT_TAGS.has(name)) {
        i = findRawTextClose(html, i, name).end;
      }
      continue;
    }
    i = lt + 1;
  }
  return { openEnd, closeStart };
}

function wrapWorld(html) {
  const body = findBodyTags(html);
  if (body.openEnd === null) {
    return `${VIEWPORT_OPEN}${WORLD_OPEN}${html}</div></div>`;
  }
  const innerEnd = body.closeStart === null ? html.length : body.closeStart;
  const tail = body.closeStart === null ? '' : html.slice(body.closeStart);
  const inner = html.slice(body.openEnd, innerEnd);
  return `${html.slice(0, body.openEnd)}${VIEWPORT_OPEN}${WORLD_OPEN}${inner}</div></div>${tail}`;
}

export function buildPanelDocument({
  code,
  theme = 'mocha',
  nonce = null,
} = {}) {
  const bridgeNonce = typeof nonce === 'string' && nonce.length > 0 ? nonce : crypto.randomBytes(16).toString('hex');
  const boot = {
    theme: theme === 'latte' ? 'latte' : 'mocha',
  };
  const script = BRIDGE_SCRIPT.replace('"__BOOT__"', () => safeJson(boot))
    .replace('"__THEMES__"', () => safeJson(PANEL_THEMES))
    .replace('"__NONCE__"', () => safeJson(bridgeNonce));
  const snippet =
    `<meta http-equiv="Content-Security-Policy" content="${PANEL_CSP}">` +
    `<style id="ss-theme">${themeStyle()}</style>` +
    `<script id="ss-bridge">${script}</script>`;
  const source = typeof code === 'string' ? code : '';
  const doctypeMatch = DOCTYPE_RE.exec(source);
  const doctype = doctypeMatch ? doctypeMatch[0].trim() : '<!doctype html>';
  const rest = doctypeMatch ? source.slice(doctypeMatch[0].length) : source;
  // CSP meta and bridge script go at the very front regardless of comments or fake <head> tags in user code.
  const hasRealBody = findBodyTags(rest).openEnd !== null;
  const document = hasRealBody
    ? `${doctype}<head>${snippet}</head>${rest}`
    : `${doctype}<html><head>${snippet}</head><body>${rest}</body></html>`;
  return wrapWorld(document);
}
