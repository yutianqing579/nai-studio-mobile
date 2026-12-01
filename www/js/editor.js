// Prompt editor: tags as chips with Chinese translations, or plain text.
import { h, icon, iconBtn, sheet, toast, btn, confirmDialog, choose, rangeControl, longPress, scrollParent, pushBack } from './ui.js';
import { parseChips, chipsToString, editChip, makeChip, fmtWeight, randomTokens, randomToken } from './prompt.js';
import * as dict from './dict.js';
import { state, on, pools, promptModeOf, setPromptMode } from './store.js';
import { copyText, readClipboard } from './native.js';

function translateChip(chip) {
  if (chip.kind === 'random') return '随机块';
  if (chip.kind === 'text') return '文字';
  const parts = chip.text.split(/[,，]/).map((p) => p.trim().replace(/^[{[]+|[}\]]+$/g, '')).filter(Boolean);
  const tr = parts.map((p) => dict.translate(p) || '').filter(Boolean);
  return tr.join('，');
}

export function autocomplete(input, onPick, { limit = 8 } = {}) {
  const list = h('div.ac-list');
  let items = [];
  let active = -1;
  const render = () => {
    list.replaceChildren(
      ...items.map((r, i) =>
        h(
          'button.ac-item' + (i === active ? '.active' : ''),
          {
            type: 'button',
            onpointerdown: (e) => e.preventDefault(),
            onclick: () => pick(r),
          },
          h('span.ac-tag', {}, r.tag.replace(/_/g, ' ')),
          h('span.ac-cn', {}, r.cn),
          h('span.ac-cat', {}, r.user ? '我的' : r.phrase ? '常用' : dict.CATEGORIES[r.cat]?.[1] || ''),
        ),
      ),
    );
    list.classList.toggle('show', items.length > 0);
  };
  const pick = (r) => {
    items = [];
    render();
    onPick(r);
  };
  const update = () => {
    const raw = input.value;
    const seg = raw.split(/[,，]/).pop().trim();
    if (!seg || seg.length < 1 || !dict.isReady() || /::|__/.test(seg)) {
      items = [];
    } else {
      items = dict.search(seg, { limit });
    }
    active = -1;
    render();
  };
  input.addEventListener('input', update);
  input.addEventListener('focus', update);
  input.addEventListener('blur', () =>
    setTimeout(() => {
      items = [];
      render();
    }, 150),
  );
  input.addEventListener('keydown', (e) => {
    if (!items.length) return;
    if (e.key === 'ArrowDown') {
      active = (active + 1) % items.length;
      render();
      e.preventDefault();
    } else if (e.key === 'ArrowUp') {
      active = (active - 1 + items.length) % items.length;
      render();
      e.preventDefault();
    } else if (e.key === 'Enter' && active >= 0) {
      pick(items[active]);
      e.preventDefault();
    }
  });
  return list;
}

/**
 * opts: { title, get, set, allowRandom, extraTools, placeholder, badge,
 *         modeKey: which box this is ('base', 'negative', 'char:<id>', …); each box keeps its own text / tag display }
 */
export function promptEditor(opts) {
  const root = h('div.prompt-editor');
  const body = h('div.pe-body');
  const head = h('div.pe-head');
  let chips = parseChips(opts.get());

  const commit = (newChips) => {
    chips = newChips;
    opts.set(chipsToString(chips));
    renderBody();
  };

  const currentMode = () => localMode || promptModeOf(opts.modeKey);
  function toggleMode() {
    const next = currentMode() === 'chips' ? 'text' : 'chips';
    if (opts.modeKey) setPromptMode(opts.modeKey, next);
    else localMode = next;
    chips = parseChips(opts.get());
    renderBody();
  }
  let localMode = null;

  function renderHead() {
    const mode = currentMode();
    head.replaceChildren(
      h('div.pe-title', {}, opts.title, opts.badge ? h('span.pe-badge', {}, opts.badge) : null),
      h(
        'div.pe-tools',
        {},
        opts.extraTools ? opts.extraTools() : null,
        iconBtn(mode === 'chips' ? 'ri-text' : 'ri-price-tag-3-line', toggleMode, {
          title: mode === 'chips' ? '切换为文本' : '切换为 Tag',
        }),
        iconBtn('ri-more-2-fill', () => moreMenu(), { title: '更多' }),
      ),
    );
  }

  async function moreMenu() {
    const options = [
      { value: 'copy', label: '复制这一段', icon: 'ri-file-copy-line' },
      { value: 'paste', label: '粘贴到末尾', icon: 'ri-clipboard-line' },
      { value: 'replace', label: '用剪贴板替换', icon: 'ri-exchange-line' },
      { value: 'material', label: '插入素材片段', icon: 'ri-bookmark-3-line' },
      { value: 'save', label: '存为素材片段', icon: 'ri-bookmark-line' },
    ];
    if (opts.allowRandom) options.push({ value: 'random', label: '插入随机块', icon: 'ri-dice-line' });
    options.push({ value: 'clear', label: '清空', icon: 'ri-delete-bin-line' });
    const v = await choose(opts.title, options);
    const text = opts.get();
    if (v === 'copy') {
      await copyText(text);
      toast('已复制');
    } else if (v === 'paste' || v === 'replace') {
      const clip = (await readClipboard()).trim();
      if (!clip) return toast('剪贴板是空的');
      opts.set(v === 'paste' ? [text.trim().replace(/[,，]\s*$/, ''), clip].filter(Boolean).join(', ') : clip);
      refresh();
    } else if (v === 'material') {
      const snippets = state.materials.filter((m) => m.kind === 'snippet');
      if (!snippets.length) return toast('还没有素材片段，可以在「素材」里新建');
      const id = await choose('插入素材片段', snippets.map((m) => ({ value: m.id, label: m.name, hint: m.text.slice(0, 80) })));
      const m = snippets.find((x) => x.id === id);
      if (!m) return;
      opts.set([text.trim().replace(/[,，]\s*$/, ''), m.text].filter(Boolean).join(', '));
      m.uses = (m.uses || 0) + 1;
      import('./store.js').then((s) => s.saveMaterial(m));
      refresh();
    } else if (v === 'save') {
      if (!text.trim()) return toast('这一段是空的');
      const { promptDialog } = await import('./ui.js');
      const name = await promptDialog('素材名称', opts.title);
      if (!name) return;
      const s = await import('./store.js');
      await s.saveMaterial({ kind: 'snippet', name, text });
      toast('已存为素材');
    } else if (v === 'random') {
      await insertRandom();
    } else if (v === 'clear') {
      if (text.trim() && !(await confirmDialog('清空这一段提示词？'))) return;
      opts.set('');
      refresh();
    }
  }

  async function insertRandom() {
    const list = pools();
    if (!list.length) return toast('还没有随机池，可以在「素材 → 随机池」里新建');
    const name = await choose('选择随机池', list.map((p) => ({ value: p.name, label: p.name, hint: `${p.entries?.length || 0} 项` })));
    if (!name) return;
    const count = await choose('每张抽几项', [1, 2, 3, 4, 5].map((n) => ({ value: n, label: `${n} 项` })), 1);
    if (!count) return;
    const token = randomToken({ pool: name, count });
    const text = opts.get();
    opts.set([text.trim().replace(/[,，]\s*$/, ''), token].filter(Boolean).join(', '));
    refresh();
  }

  function chipSheet(index) {
    const chip = chips[index];
    if (chip.kind === 'random') return randomSheet(index);
    let text = chip.text;
    let weight = chip.weight;
    const input = h('textarea.input', { value: text, rows: chip.kind === 'text' ? 4 : 2 });
    const wOut = h('span.weight-value', {}, fmtWeight(weight));
    const range = rangeControl({
      min: -1,
      max: 3,
      step: 0.05,
      value: weight,
      onInput: (v) => {
        weight = v;
        wOut.textContent = fmtWeight(weight);
      },
    });
    const setW = (w) => {
      range.setValue(w);
      weight = range.getValue();
      wOut.textContent = fmtWeight(weight);
    };
    const tr = h('div.chip-tr', {}, translateChip(chip) || '没有找到译文');
    input.addEventListener('input', () => (tr.textContent = translateChip(makeChip(input.value)) || '没有找到译文'));
    const content = h(
      'div.chip-editor',
      {},
      input,
      tr,
      chip.kind === 'tag'
        ? h(
            'div.weight-box',
            {},
            h('div.field-row', {}, h('label', {}, '权重'), wOut),
            range,
            h('div.quick-weights', {}, [0.6, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.5].map((w) => h('button.mini', { type: 'button', onclick: () => setW(w) }, String(w)))),
          )
        : null,
      h(
        'div.chip-moves',
        {},
        btn('前移', () => {
          if (index > 0) {
            const c = [...chips];
            [c[index - 1], c[index]] = [c[index], c[index - 1]];
            commit(c);
            s.close();
          }
        }, { iconName: 'ri-arrow-left-line', cls: 'ghost small' }),
        btn('后移', () => {
          if (index < chips.length - 1) {
            const c = [...chips];
            [c[index + 1], c[index]] = [c[index], c[index + 1]];
            commit(c);
            s.close();
          }
        }, { iconName: 'ri-arrow-right-line', cls: 'ghost small' }),
        btn('复制', async () => {
          await copyText(chip.text);
          toast('已复制');
        }, { iconName: 'ri-file-copy-line', cls: 'ghost small' }),
        btn('词典', () => editTranslation(chip.text), { iconName: 'ri-translate-2', cls: 'ghost small' }),
      ),
      chips.length > 1 ? h('div.help.chip-drag-hint', {}, icon('ri-drag-move-2-line'), ' 长按 Tag 可以直接拖到想要的位置') : null,
    );
    const s = sheet({
      title: '编辑 Tag',
      content,
      actions: [
        {
          label: '删除',
          cls: 'danger ghost',
          icon: 'ri-delete-bin-line',
          onClick: () => commit(chips.filter((_, i) => i !== index)),
        },
        {
          label: '完成',
          cls: 'primary',
          onClick: () => {
            const t = input.value.trim();
            if (!t) return commit(chips.filter((_, i) => i !== index));
            if (t === chip.text && Math.abs(weight - chip.weight) < 0.001) return;
            const c = [...chips];
            if (chip.kind === 'tag' && /[,，]/.test(t) && Math.abs(weight - 1) < 0.001) {
              c.splice(index, 1, ...parseChips(t));
            } else c[index] = editChip(chip, { text: t, weight });
            commit(c);
          },
        },
      ],
    });
  }

  async function editTranslation(tag) {
    const { promptDialog } = await import('./ui.js');
    const cur = dict.lookup(tag);
    const cn = await promptDialog(`「${tag}」的译文`, cur?.cn || '');
    if (cn === null) return;
    await dict.setUser(tag, cn, cur?.cat ?? 0);
    toast('译文已保存');
    renderBody();
  }

  function randomSheet(index) {
    const chip = chips[index];
    const tok = randomTokens(chip.text)[0];
    const pool = tok && pools().find((p) => p.name === tok.pool);
    sheet({
      title: '随机块',
      content: h(
        'div.random-info',
        {},
        h('div.mono', {}, chip.text),
        tok
          ? h('p.help', {}, `每张图生成前从「${tok.pool}」抽 ${tok.count} 项${tok.repeat ? '（可重复）' : ''}${tok.min !== null ? `，每项权重在 ${tok.min}–${tok.max} 之间随机` : ''}。`)
          : null,
        pool
          ? h('div.pool-preview', {}, (pool.entries || []).slice(0, 30).map((e) => h('span.chip.small', {}, e.text)))
          : h('p.warn', {}, '找不到这个随机池，生成时会报错。'),
      ),
      actions: [
        { label: '删除', cls: 'danger ghost', onClick: () => commit(chips.filter((_, i) => i !== index)) },
        { label: '好', cls: 'primary' },
      ],
    });
  }

  // ---------- long press a tag, then drag it to its new place ----------
  const LIFT = 22; // the picked-up tag floats a little above the finger so it stays visible
  let rd = null;

  function startReorder(el, p, lp) {
    const wrap = el.parentElement;
    if (rd || !wrap || wrap.querySelectorAll(':scope > .chip').length < 2) return false;
    const r = el.getBoundingClientRect();
    const ghost = el.cloneNode(true);
    ghost.classList.add('chip-ghost');
    ghost.style.width = r.width + 'px';
    document.body.append(ghost);
    el.classList.add('chip-placeholder');
    root.classList.add('reordering');
    rd = {
      el,
      wrap,
      ghost,
      w: r.width,
      h: r.height,
      dx: p.x - r.left,
      dy: p.y - r.top,
      x: p.x,
      y: p.y,
      scroller: scrollParent(wrap),
      lockUntil: 0,
      raf: 0,
      release: pushBack(() => lp.cancel()),
    };
    drawGhost();
    rd.raf = requestAnimationFrame(autoScroll);
    return true;
  }

  function drawGhost() {
    rd.ghost.style.transform = `translate(${rd.x - rd.dx}px, ${rd.y - rd.dy - LIFT}px) scale(1.06)`;
  }

  function moveReorder(x, y) {
    if (!rd) return;
    rd.x = x;
    rd.y = y;
    drawGhost();
    placeHolder();
  }

  /** Moves the placeholder next to the tag nearest the floating copy. Uses layout boxes, not animated ones. */
  function placeHolder() {
    if (!rd || performance.now() < rd.lockUntil) return;
    const { wrap, el } = rd;
    const wr = wrap.getBoundingClientRect();
    const cx = rd.x - rd.dx + rd.w / 2 - wr.left;
    const cy = rd.y - rd.dy - LIFT + rd.h / 2 - wr.top;
    const box = (c) => ({ l: c.offsetLeft, t: c.offsetTop, r: c.offsetLeft + c.offsetWidth, b: c.offsetTop + c.offsetHeight });
    const pb = box(el);
    if (cx >= pb.l && cx <= pb.r && cy >= pb.t && cy <= pb.b) return;
    const others = [...wrap.querySelectorAll(':scope > .chip')].filter((c) => c !== el);
    let best = null;
    let bestD = Infinity;
    let after = false;
    let lowest = -Infinity;
    for (const c of others) {
      const b = box(c);
      lowest = Math.max(lowest, b.b);
      const ddx = cx < b.l ? b.l - cx : cx > b.r ? cx - b.r : 0;
      const ddy = cy < b.t ? b.t - cy : cy > b.b ? cy - b.b : 0;
      const d = ddy * 1000 + ddx; // nearest line first, then nearest tag in that line
      if (d < bestD) {
        bestD = d;
        best = c;
        after = cx > (b.l + b.r) / 2;
      }
    }
    if (!best) return;
    let ref = after ? best.nextElementSibling : best;
    if (cy > lowest + 4) ref = addWrap; // below every tag: to the end
    if (ref === el || el.nextElementSibling === ref) return;
    flip(() => wrap.insertBefore(el, ref));
    rd.lockUntil = performance.now() + 60;
  }

  /** Slides the other tags from where they were to where they are now. */
  function flip(mutate) {
    const els = [...rd.wrap.querySelectorAll(':scope > .chip')].filter((c) => c !== rd.el);
    const before = new Map(els.map((c) => [c, c.getBoundingClientRect()]));
    mutate();
    for (const c of els) {
      const a = before.get(c);
      const b = c.getBoundingClientRect();
      const dx = a.left - b.left;
      const dy = a.top - b.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      c.style.transition = 'none';
      c.style.transform = `translate(${dx}px, ${dy}px)`;
      c.getBoundingClientRect();
      c.style.transition = 'transform 140ms ease';
      c.style.transform = '';
    }
  }

  /** Scrolls the page while the finger is held near its top or bottom edge. */
  function autoScroll() {
    if (!rd) return;
    const sc = rd.scroller;
    const page = sc === document.scrollingElement || sc === document.documentElement;
    const r = page ? { top: 0, bottom: innerHeight } : sc.getBoundingClientRect();
    const top = Math.max(r.top, 0);
    const bottom = Math.min(r.bottom, innerHeight);
    const zone = 70;
    let v = 0;
    if (rd.y < top + zone) v = -((top + zone - rd.y) / zone) * 16;
    else if (rd.y > bottom - zone) v = ((rd.y - (bottom - zone)) / zone) * 16;
    if (v) {
      const was = sc.scrollTop;
      sc.scrollTop += Math.max(-18, Math.min(18, v));
      if (sc.scrollTop !== was) placeHolder();
    }
    rd.raf = requestAnimationFrame(autoScroll);
  }

  function endReorder(dropped) {
    if (!rd) return;
    const { el, wrap, ghost } = rd;
    cancelAnimationFrame(rd.raf);
    ghost.remove();
    rd.release();
    rd = null;
    el.classList.remove('chip-placeholder');
    root.classList.remove('reordering');
    const order = [...wrap.querySelectorAll(':scope > .chip')].map((c) => Number(c.dataset.i));
    if (!dropped || !el.isConnected || order.length !== chips.length || order.every((v, k) => v === k)) return renderBody();
    commit(order.map((k) => chips[k]));
  }

  function renderBody() {
    if (rd) return endReorder(false);
    renderHead();
    if (currentMode() === 'text') {
      const ta = h('textarea.input.pe-text', { value: opts.get(), rows: 4, placeholder: opts.placeholder || '' });
      const grow = () => {
        ta.style.height = 'auto';
        ta.style.height = Math.min(window.innerHeight * 0.6, ta.scrollHeight + 2) + 'px';
      };
      ta.addEventListener('input', () => {
        opts.set(ta.value);
        chips = parseChips(ta.value);
        grow();
      });
      body.replaceChildren(ta);
      requestAnimationFrame(grow);
      return;
    }
    const showTr = state.settings.showTranslation;
    const addWrap = ensureAdd();
    let wrap = body.querySelector(':scope > .chips');
    if (!wrap) {
      wrap = h('div.chips');
      body.replaceChildren(wrap);
    }
    for (const old of [...wrap.children]) if (old !== addWrap) old.remove();
    if (addWrap.parentNode !== wrap) wrap.append(addWrap);
    chips.forEach((chip, i) => {
      const tr = showTr ? translateChip(chip) : '';
      const cls =
        chip.kind === 'random' ? '.random' : chip.kind === 'text' ? '.textblock' : chip.weight > 1.001 ? '.up' : chip.weight < 0.999 ? '.down' : '';
      const el = h(
        'button.chip' + cls,
        { type: 'button', onclick: () => chipSheet(i), 'data-i': String(i) },
        chip.kind === 'random' ? icon('ri-dice-line') : null,
        h('span.chip-main', {}, chip.text),
        chip.kind === 'tag' && Math.abs(chip.weight - 1) > 0.001 ? h('span.chip-w', {}, fmtWeight(chip.weight)) : null,
        tr ? h('span.chip-sub', {}, tr) : null,
      );
      const lp = longPress(el, {
        onLong: (p) => startReorder(el, p, lp),
        onMove: (x, y) => moveReorder(x, y),
        onEnd: (x, y, dropped) => endReorder(dropped),
      });
      wrap.insertBefore(el, addWrap);
    });
    addInput.placeholder = chips.length ? '添加…' : opts.placeholder || '输入英文 Tag 或中文搜索';
  }

  let addWrap = null;
  let addInput = null;
  function ensureAdd() {
    if (addWrap) return addWrap;
    const add = h('input.chip-input', {
      type: 'text',
      enterkeyhint: 'done',
      autocapitalize: 'off',
      autocomplete: 'off',
      spellcheck: false,
    });
    addInput = add;
    const addText = (t) => {
      const parts = parseChips(t);
      add.value = '';
      if (!parts.length) return;
      commit([...chips, ...parts]);
    };
    const list = autocomplete(add, (r) => {
      const before = add.value.split(/[,，]/).slice(0, -1).join(', ');
      addText([before, r.tag.replace(/_/g, ' ')].filter(Boolean).join(', '));
    });
    add.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.defaultPrevented) {
        e.preventDefault();
        if (add.value.trim()) addText(add.value);
      } else if (e.key === 'Backspace' && !add.value && chips.length) {
        chipSheet(chips.length - 1);
      }
    });
    add.addEventListener('input', () => {
      if (/[,，]\s*$/.test(add.value) && add.value.replace(/[,，\s]/g, '')) addText(add.value);
    });
    add.addEventListener('blur', () => {
      setTimeout(() => {
        if (add.isConnected && add.value.trim() && document.activeElement !== add) addText(add.value);
      }, 200);
    });
    addWrap = h('div.chip-add', {}, add, list);
    return addWrap;
  }

  function refresh() {
    chips = parseChips(opts.get());
    renderBody();
  }

  // re-render only when something this box shows has changed
  let seen = `${state.settings.promptMode}|${state.settings.showTranslation}`;
  const offs = [
    on('settings', () => {
      const now = `${state.settings.promptMode}|${state.settings.showTranslation}`;
      if (now === seen) return;
      seen = now;
      localMode = null;
      renderBody();
    }),
  ];
  root.append(head, body);
  renderBody();
  root.refresh = refresh;
  root.dispose = () => offs.forEach((f) => f());
  return root;
}
