// Small DOM helpers: element builder, toasts, bottom sheets, dialogs and the back stack.

export function h(tag, attrs = {}, ...children) {
  const [name, ...classes] = tag.split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(attrs || {})) {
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

// ---------- toast ----------
let toastTimer;
export function toast(message, kind = '') {
  let el = document.getElementById('toast');
  if (!el) {
    el = h('div', { id: 'toast' });
    document.body.append(el);
  }
  el.className = 'show ' + kind;
  el.textContent = message;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.className = ''), kind === 'error' ? 4200 : 2400);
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

export function promptDialog(title, value = '', { placeholder = '', multiline = false, ok = '确定' } = {}) {
  return new Promise((resolve) => {
    let result = null;
    const input = multiline
      ? h('textarea.input', { value, placeholder, rows: 6 })
      : h('input.input', { value, placeholder, type: 'text' });
    sheet({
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

export function slider({ label, min, max, step, value, onChange, format = (v) => v, help }) {
  const out = h('span.slider-value', {}, format(value));
  const input = h('input.range', { type: 'range', min, max, step, value });
  input.addEventListener('input', () => {
    out.textContent = format(Number(input.value));
    onChange(Number(input.value), false);
  });
  input.addEventListener('change', () => onChange(Number(input.value), true));
  return h('div.field', {}, h('div.field-row', {}, h('label', {}, label), out), input, help ? h('div.help', {}, help) : null);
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
