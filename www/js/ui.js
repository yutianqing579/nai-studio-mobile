// Small DOM helpers: element builder, toasts, bottom sheets, dialogs and the back stack.
import { haptic } from './native.js';

export function h(tag, attrs = {}, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'draggable') {
      el.draggable = !!v;
      continue;
    }
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = [el.className, v].filter(Boolean).join(' ');
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'html') el.innerHTML = v;
    else if (k in el && k !== 'list' && k !== 'type') {
      try {
        el[k] = v;
      } catch {
        el.setAttribute(k, v);
      }
    } else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const icon = (name, cls = '') => h('i.' + name + (cls ? '.' + cls : ''));

export function btn(label, onClick, { iconName, cls = '', disabled = false, title } = {}) {
  return h(
    'button.btn' + (cls ? '.' + cls.split(' ').join('.') : ''),
    { onclick: onClick, disabled, title, type: 'button' },
    iconName ? icon(iconName) : null,
    label ? h('span', {}, label) : null,
  );
}

export function iconBtn(iconName, onClick, { title = '', cls = '' } = {}) {
  return h('button.icon-btn' + (cls ? '.' + cls : ''), { onclick: onClick, type: 'button', 'aria-label': title, title }, icon(iconName));
}

// ---------- back stack ----------
const backStack = [];
export function pushBack(fn) {
  backStack.push(fn);
  return () => {
    const i = backStack.lastIndexOf(fn);
    if (i >= 0) backStack.splice(i, 1);
  };
}
export function handleBack() {
  const fn = backStack.pop();
  if (fn) {
    fn();
    return true;
  }
  return false;
}

/**
 * Replaces el's children like replaceChildren, but skips null / undefined / booleans and flattens arrays.
 * (replaceChildren itself turns null into the text "null".)
 */
export function fill(el, ...kids) {
  el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && typeof k !== 'boolean'));
  return el;
}

// ---------- long press (optionally followed by a drag) ----------
/**
 * Android's WebView runs its own long press at about 400 ms (context menu, dragging an image) and may
 * cancel the pointer when it does. So we fire a little earlier, also take its `contextmenu` as the long
 * press, and drive a touch drag with touch events, which keep coming to the element even if the
 * pointer gets cancelled. A click right after a long press is swallowed.
 * opts: { delay, slop, onLong(p) → return true to start a drag, onMove(x, y), onEnd(x, y, dropped) }
 */
// The click that may follow a long press is dropped wherever it lands: the pressed element is often
// re-drawn by then. The guard lifts shortly after the finger comes up, or at the next press.
let tapGuard = false;
let dropGuard = null;
export function guardNextClick() {
  dropGuard?.();
  tapGuard = true;
  let timer = null;
  const ends = ['pointerup', 'touchend', 'mouseup'];
  const done = () => {
    ends.forEach((n) => window.removeEventListener(n, done, true));
    timer = setTimeout(clear, 400);
  };
  const clear = () => {
    ends.forEach((n) => window.removeEventListener(n, done, true));
    window.removeEventListener('pointerdown', clear, true);
    clearTimeout(timer);
    tapGuard = false;
    dropGuard = null;
  };
  dropGuard = clear;
  ends.forEach((n) => window.addEventListener(n, done, true));
  window.addEventListener('pointerdown', clear, true); // a new press is a new gesture
}
window.addEventListener(
  'click',
  (e) => {
    if (!tapGuard) return;
    tapGuard = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  },
  true,
);

export function longPress(el, { delay = 380, slop = 10, onLong, onMove, onEnd } = {}) {
  let start = null;
  let timer = null;
  let armed = false;
  let dragging = false;
  let touchId = null;
  let last = { x: 0, y: 0 };
  const disarm = () => {
    armed = false;
    clearTimeout(timer);
    timer = null;
  };

  function fire() {
    if (!armed || !start) return;
    disarm();
    guardNextClick();
    haptic();
    const drag = onLong?.({ ...start }) === true && !!onMove;
    if (!drag) {
      start = null;
      return;
    }
    dragging = true;
    if (start.type !== 'touch') {
      window.addEventListener('pointermove', pMove, true);
      window.addEventListener('pointerup', pUp, true);
      window.addEventListener('pointercancel', pCancel, true);
    }
  }

  function finish(dropped, p) {
    if (!dragging) return;
    dragging = false;
    window.removeEventListener('pointermove', pMove, true);
    window.removeEventListener('pointerup', pUp, true);
    window.removeEventListener('pointercancel', pCancel, true);
    if (p) last = { x: p.clientX, y: p.clientY };
    start = null;
    touchId = null;
    onEnd?.(last.x, last.y, dropped);
  }
  const pMove = (e) => {
    if (!start || e.pointerId !== start.id) return;
    last = { x: e.clientX, y: e.clientY };
    onMove(last.x, last.y);
  };
  const pUp = (e) => start && e.pointerId === start.id && finish(true, e);
  const pCancel = (e) => start && e.pointerId === start.id && finish(false, e);

  el.addEventListener('pointerdown', (e) => {
    if (e.button > 0 || dragging) return;
    start = { x: e.clientX, y: e.clientY, id: e.pointerId, type: e.pointerType };
    last = { x: e.clientX, y: e.clientY };
    disarm();
    armed = true;
    timer = setTimeout(fire, delay);
  });
  el.addEventListener('pointermove', (e) => {
    if (!armed || !start || e.pointerId !== start.id) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > slop) {
      disarm(); // it is a scroll
      start = null;
    }
  });
  el.addEventListener('pointerup', () => {
    if (dragging) return;
    disarm();
    start = null;
  });
  el.addEventListener('pointercancel', () => {
    if (dragging || !armed) return;
    // this may be WebView starting its own long press: let its contextmenu, if any, still count
    clearTimeout(timer);
    timer = setTimeout(() => {
      disarm();
      start = null;
    }, 150);
  });
  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (armed) fire();
  });
  el.addEventListener('dragstart', (e) => e.preventDefault());

  // touch drags follow the finger with touch events
  el.addEventListener(
    'touchstart',
    (e) => {
      if (!dragging && e.touches.length === 1) touchId = e.changedTouches[0].identifier;
    },
    { passive: true },
  );
  const ourTouch = (list) => (touchId === null ? list[0] : [...list].find((t) => t.identifier === touchId));
  el.addEventListener(
    'touchmove',
    (e) => {
      if (!dragging || start?.type !== 'touch') return;
      e.preventDefault(); // the page must not scroll under the finger
      const t = ourTouch(e.touches);
      if (!t) return;
      last = { x: t.clientX, y: t.clientY };
      onMove(last.x, last.y);
    },
    { passive: false },
  );
  el.addEventListener('touchend', (e) => {
    if (!dragging || start?.type !== 'touch') return;
    const t = ourTouch(e.changedTouches);
    if (t) finish(true, t);
  });
  el.addEventListener('touchcancel', (e) => {
    if (!dragging || start?.type !== 'touch') return;
    finish(false, ourTouch(e.changedTouches));
  });

  return { cancel: () => finish(false), get dragging() { return dragging; } };
}

/** The nearest ancestor that scrolls vertically (or the page). */
export function scrollParent(el) {
  for (let n = el.parentElement; n && n !== document.body; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight + 1) return n;
  }
  return document.scrollingElement || document.documentElement;
}

// ---------- toast ----------
let toastTimer;
/** opts.action / opts.onAction add a button to the toast, e.g. 撤销. */
export function toast(message, kind = '', { action, onAction } = {}) {
  let el = document.getElementById('toast');
  if (!el) {
    el = h('div', { id: 'toast' });
    document.body.append(el);
  }
  const hide = () => (el.className = '');
  el.className = 'show ' + kind + (action ? ' has-act' : '');
  if (action)
    el.replaceChildren(
      h('span', {}, message),
      h('button.toast-act', {
        type: 'button',
        onclick: () => {
          clearTimeout(toastTimer);
          hide();
          onAction?.();
        },
      }, action),
    );
  else el.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hide, action ? 5000 : kind === 'error' ? 4200 : 2400);
}

// ---------- sheets ----------
export function sheet({ title = '', content, actions = [], full = false, onClose, cls = '' } = {}) {
  const layer = h('div.sheet-layer' + (cls ? '.' + cls : ''));
  const panel = h('div.sheet' + (full ? '.full' : ''));
  const body = h('div.sheet-body');
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    removeBack();
    layer.classList.remove('open');
    setTimeout(() => layer.remove(), 220);
    onClose?.();
  };
  const removeBack = pushBack(close);
  const header = h(
    'div.sheet-head',
    {},
    h('div.sheet-grip'),
    h('div.sheet-title-row', {}, h('div.sheet-title', {}, title), iconBtn('ri-close-line', close, { title: '关闭' })),
  );
  if (typeof content === 'function') content = content(close);
  append(body, [content]);
  panel.append(header, body);
  if (actions.length) {
    panel.append(
      h(
        'div.sheet-actions',
        {},
        actions.map((a) =>
          btn(a.label, async () => {
            const r = await a.onClick?.(close);
            if (r !== false && !a.keepOpen) close();
          }, { cls: a.cls || '', iconName: a.icon, disabled: a.disabled }),
        ),
      ),
    );
  }
  layer.append(panel);
  layer.addEventListener('click', (e) => {
    if (e.target === layer) close();
  });
  document.body.append(layer);
  requestAnimationFrame(() => layer.classList.add('open'));
  return { close, body, panel, layer };
}

/** A list of choices in a sheet. Resolves with the chosen value or undefined. */
export function choose(title, options, current) {
  return new Promise((resolve) => {
    let value;
    const s = sheet({
      title,
      content: (close) =>
        h(
          'div.choice-list',
          {},
          options.map((o) =>
            h(
              'button.choice' + (o.value === current ? '.active' : ''),
              {
                type: 'button',
                disabled: o.disabled,
                onclick: () => {
                  value = o.value;
                  close();
                },
              },
              o.icon ? icon(o.icon) : null,
              h('div.choice-text', {}, h('div.choice-label', {}, o.label), o.hint ? h('div.choice-hint', {}, o.hint) : null),
              o.value === current ? icon('ri-check-line') : null,
            ),
          ),
        ),
      onClose: () => resolve(value),
    });
    return s;
  });
}

export function confirmDialog(message, { title = '确认', ok = '确定', cancel = '取消', danger = false } = {}) {
  return new Promise((resolve) => {
    let result = false;
    sheet({
      title,
      content: h('div.dialog-text', {}, message),
      actions: [
        { label: cancel, cls: 'ghost' },
        { label: ok, cls: danger ? 'danger' : 'primary', onClick: () => (result = true) },
      ],
      onClose: () => resolve(result),
    });
  });
}

export function promptDialog(title, value = '', { placeholder = '', multiline = false, ok = '确定', inputmode } = {}) {
  return new Promise((resolve) => {
    let result = null;
    const input = multiline
      ? h('textarea.input', { value, placeholder, rows: 6 })
      : h('input.input', { value, placeholder, type: 'text', inputmode });
    if (!multiline)
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          s.panel.querySelector('.sheet-actions .btn.primary')?.click();
        }
      });
    const s = sheet({
      title,
      content: input,
      actions: [
        { label: '取消', cls: 'ghost' },
        { label: ok, cls: 'primary', onClick: () => (result = input.value) },
      ],
      onClose: () => resolve(result),
    });
    setTimeout(() => input.focus(), 250);
  });
}

// ---------- form bits ----------
export function segmented(options, value, onChange, { small = false } = {}) {
  const wrap = h('div.seg' + (small ? '.small' : ''));
  const render = () => {
    wrap.replaceChildren(
      ...options.map(([v, label]) =>
        h('button' + (v === value ? '.active' : ''), {
          type: 'button',
          onclick: () => {
            value = v;
            render();
            onChange(v);
          },
        }, label),
      ),
    );
  };
  render();
  return wrap;
}

export function toggle(checked, onChange) {
  const el = h('button.toggle' + (checked ? '.on' : ''), { type: 'button', role: 'switch', 'aria-checked': String(!!checked) }, h('span'));
  el.addEventListener('click', () => {
    checked = !checked;
    el.classList.toggle('on', checked);
    el.setAttribute('aria-checked', String(checked));
    onChange(checked);
  });
  return el;
}

/**
 * A slider that ignores the touches of scrolling: it only moves when the finger drags
 * sideways, a vertical swipe scrolls the page, and a tap changes nothing.
 * Dragging is relative (the value moves with the finger, it does not jump to where you touched).
 * Returns the element; el.setValue(v) changes it from outside.
 */
export function rangeControl({ min, max, step, value, format = (v) => v, onInput, onCommit, buttons = true }) {
  const decimals = (String(step).split('.')[1] || '').length;
  const snap = (v) => {
    const n = Math.round((Number(v) - min) / step) * step + min;
    return Math.min(max, Math.max(min, Number(n.toFixed(decimals))));
  };
  let cur = snap(value);
  const fill = h('div.sl-fill');
  const thumb = h('div.sl-thumb');
  const inner = h('div.sl-inner', {}, h('div.sl-rail', {}, fill), thumb);
  const track = h('div.sl-track', { role: 'slider', tabindex: 0, 'aria-valuemin': min, 'aria-valuemax': max }, inner);
  const paint = () => {
    const p = max > min ? ((cur - min) / (max - min)) * 100 : 0;
    fill.style.width = p + '%';
    thumb.style.left = p + '%';
    track.setAttribute('aria-valuenow', String(cur));
    track.setAttribute('aria-valuetext', String(format(cur)));
  };
  const set = (v, commit = false) => {
    const n = snap(v);
    const changed = n !== cur;
    cur = n;
    paint();
    if (changed) onInput?.(cur);
    if (commit) onCommit?.(cur);
  };

  // ---- dragging ----
  let drag = null;
  const SLOP = 8;
  track.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, v: cur, active: false };
  });
  track.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.active) {
      if (Math.abs(dy) > SLOP && Math.abs(dy) >= Math.abs(dx)) {
        drag = null; // a vertical swipe: leave it to scrolling
        return;
      }
      if (Math.abs(dx) < SLOP) return;
      drag.active = true;
      drag.x = e.clientX;
      drag.v = cur;
      drag.w = inner.getBoundingClientRect().width || 1;
      // touch is already captured by the browser; capturing again would fire lostpointercapture
      if (e.pointerType === 'mouse') track.setPointerCapture?.(e.pointerId);
      track.classList.add('dragging');
      return;
    }
    e.preventDefault();
    set(drag.v + ((e.clientX - drag.x) / drag.w) * (max - min));
  });
  const end = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const was = drag.active;
    drag = null;
    track.classList.remove('dragging');
    if (was) onCommit?.(cur);
  };
  track.addEventListener('pointerup', end);
  track.addEventListener('pointercancel', end);
  track.addEventListener('keydown', (e) => {
    const k = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
    if (!k) return;
    e.preventDefault();
    set(cur + k * step, true);
  });

  // ---- − / + : a click is one step; holding repeats. Both ignore touches that turn into a scroll. ----
  const stepButton = (dir) => {
    const b = h('button.icon-btn.sl-step', { type: 'button', 'aria-label': dir < 0 ? '减小' : '增大' }, icon(dir < 0 ? 'ri-subtract-line' : 'ri-add-line'));
    let hold;
    let repeat;
    let repeated = false;
    const stop = (commit) => {
      clearTimeout(hold);
      clearInterval(repeat);
      if (repeated && commit) onCommit?.(cur);
      if (!commit) repeated = false;
    };
    b.addEventListener('pointerdown', () => {
      repeated = false;
      hold = setTimeout(() => {
        repeated = true;
        set(cur + dir * step);
        repeat = setInterval(() => set(cur + dir * step), 80);
      }, 450);
    });
    b.addEventListener('pointerup', () => stop(true));
    b.addEventListener('pointercancel', () => stop(false));
    b.addEventListener('pointerleave', () => stop(true));
    b.addEventListener('click', () => {
      if (repeated) {
        repeated = false;
        return;
      }
      set(cur + dir * step, true);
    });
    return b;
  };

  const el = buttons ? h('div.sl-row', {}, stepButton(-1), track, stepButton(1)) : h('div.sl-row', {}, track);
  el.setValue = (v) => set(v, false);
  el.getValue = () => cur;
  el.snap = snap;
  paint();
  return el;
}

export function slider({ label, min, max, step, value, onChange, format = (v) => v, help }) {
  const out = h('button.slider-value', { type: 'button', title: '点一下输入数值' });
  const ctl = rangeControl({
    min,
    max,
    step,
    value,
    format,
    onInput: (v) => {
      out.textContent = format(v);
      onChange(v, false);
    },
    onCommit: (v) => {
      out.textContent = format(v);
      onChange(v, true);
    },
  });
  out.textContent = format(ctl.getValue());
  out.addEventListener('click', async () => {
    const raw = await promptDialog(`${label}（${min}–${max}）`, String(ctl.getValue()), { inputmode: 'decimal' });
    if (raw === null || raw.trim() === '') return;
    const n = Number(raw.replace('，', '.').trim());
    if (!Number.isFinite(n)) return toast('请输入数字');
    const v = ctl.snap(n);
    ctl.setValue(v);
    out.textContent = format(v);
    onChange(v, true);
  });
  return h('div.field', {}, h('div.field-row', {}, h('label', {}, label), out), ctl, help ? h('div.help', {}, help) : null);
}

export function field(label, control, help) {
  return h('div.field', {}, h('div.field-row', {}, h('label', {}, label), control), help ? h('div.help', {}, help) : null);
}

export function debounce(fn, ms) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

export function timeText(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Masonry that fills rows left to right: each new tile goes into the shortest column,
 * so the order reads like a row-by-row grid and loading more never moves existing tiles.
 */
export function masonry(container, { minColumn = 165, maxColumns = 5 } = {}) {
  const items = [];
  let cols = [];
  let heights = [];
  let count = 0;
  const columnCount = () => {
    const w = container.clientWidth || container.parentElement?.clientWidth || 360;
    return Math.max(2, Math.min(maxColumns, Math.floor(w / minColumn)));
  };
  function build(n) {
    cols = Array.from({ length: n }, () => h('div.masonry-col'));
    heights = new Array(n).fill(0);
    container.replaceChildren(...cols);
  }
  function place(item) {
    let best = 0;
    for (let i = 1; i < heights.length; i++) if (heights[i] < heights[best] - 1e-6) best = i;
    cols[best].append(item.el);
    heights[best] += item.ratio + 0.04; // the gap between tiles counts a little
  }
  const api = {
    add(el, ratio) {
      if (!cols.length) build(columnCount());
      const item = { el, ratio: Number.isFinite(ratio) && ratio > 0 ? Math.min(ratio, 4) : 1 };
      items.push(item);
      place(item);
      count = items.length;
    },
    clear() {
      items.length = 0;
      count = 0;
      build(columnCount());
    },
    /** Replaces the columns with a single element (an empty-state message). */
    message(el) {
      items.length = 0;
      count = 0;
      cols = [];
      heights = [];
      container.replaceChildren(el);
    },
    relayout() {
      const n = columnCount();
      if (!items.length || n === cols.length) return;
      build(n);
      for (const it of items) place(it);
    },
    get count() {
      return count;
    },
  };
  let t;
  window.addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(() => api.relayout(), 150);
  });
  return api;
}
