// Prompt editor: tags as chips with Chinese translations, or plain text.
import { h, icon, iconBtn, sheet, toast, btn, confirmDialog, choose, rangeControl, longPress, scrollParent, pushBack, promptDialog, guardNextClick, afterPress, holdPress } from './ui.js';
import { parseChips, chipsToString, editChip, makeChip, fmtWeight, randomTokens, randomToken, findDuplicates, removeDuplicates } from './prompt.js';
import { CONTROL_GROUPS, matchControl, controlConflicts, suggestControls, isV5, normControl } from './v5controls.js';
import * as dict from './dict.js';
import { state, on, emit, pools, promptModeOf, setPromptMode, saveMaterial, saveSettings } from './store.js';
import { MODELS } from './models.js';
import * as danbooru from './danbooru.js';
import { copyText, readClipboard, hapticTick } from './native.js';

// NovelAI's own quality words and the like are not Danbooru tags
const NAI_ONLY = /^(very )?aesthetic$|^masterpiece$|^(best|amazing|great|good|normal|bad|worst|low) quality$|^(very )?displeasing$|^no text$|^year \d{4}$|^\d{4}s \(style\)$|^location$|^(rating|source|score|artist|text):/i;
const firstPart = (chip) => String(chip.text).split(/[,，]/)[0].trim().replace(/^[{[(]+|[}\])]+$/g, '');
/** Tags the dictionary does not know (worth asking Danbooru about). */
function unknownTag(chip) {
  if (chip.kind !== 'tag' || matchControl(chip.text)) return false;
  const t = firstPart(chip);
  return !!t && !NAI_ONLY.test(t.replace(/_/g, ' ')) && !dict.lookup(t);
}

function translateChip(chip) {
  if (chip.kind === 'random') return '随机块';
  if (chip.kind === 'tag') {
    const ctl = matchControl(chip.text);
    if (ctl) return ctl.name;
  }
  if (chip.kind === 'text') return '文字';
  const parts = chip.text.split(/[,，]/).map((p) => p.trim().replace(/^[{[]+|[}\]]+$/g, '')).filter(Boolean);
  const tr = parts.map((p) => dict.translate(p) || '').filter(Boolean);
  if (tr.length) return tr.join('，');
  // not in the dictionary: say what Danbooru knows about it
  const info = chip.kind === 'tag' && parts.length === 1 ? danbooru.cached(parts[0]) : null;
  if (info && !info.missing) return `${danbooru.DB_CATEGORY[info.category] || '普通'} · ${danbooru.countText(info.count)} 张`;
  return '';
}

function positionAutocomplete(list) {
  const box = list.parentElement?.getBoundingClientRect();
  if (!box?.width) return;
  const editor = list.closest('.prompt-editor')?.getBoundingClientRect();
  const viewport = document.documentElement.clientWidth;
  // Keep an 8px screen margin where it doesn't make the list narrower than the input.
  const left = Math.max(0, Math.min(8, box.left), editor?.left ?? 0);
  const right = Math.min(viewport, Math.max(viewport - 8, box.right), editor?.right ?? viewport);
  const width = Math.min(Math.max(240, box.width), right - left);
  list.style.left = `${Math.max(left, Math.min(box.left, right - width)) - box.left}px`;
  list.style.width = `${width}px`;
}

window.addEventListener('resize', () => document.querySelectorAll('.ac-list.show').forEach(positionAutocomplete));

export function autocomplete(input, onPick, { limit = 8, extra = null } = {}) {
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
          r.dbsearch ? h('span.ac-tag.ac-db', {}, icon(r.loading ? 'ri-loader-4-line' : 'ri-global-line'), r.loading ? ' 正在查 Danbooru…' : ` 在 Danbooru 搜「${r.query}」`) : h('span.ac-tag', {}, r.tag.replace(/_/g, ' ')),
          r.dbsearch ? null : h('span.ac-cn', {}, r.cn),
          r.dbsearch ? null : h('span.ac-cat' + (r.v5 ? '.v5' : r.db ? '.db' : ''), {}, r.v5 ? 'V5' : r.db ? danbooru.DB_CATEGORY[r.dbcat] || 'Danbooru' : r.user ? '我的' : r.phrase ? '常用' : dict.CATEGORIES[r.cat]?.[1] || ''),
        ),
      ),
    );
    list.classList.toggle('show', items.length > 0);
    if (items.length) positionAutocomplete(list);
  };
  const pick = (r) => {
    if (r.dbsearch) {
      if (r.loading) return;
      r.loading = true;
      render();
      danbooru
        .search(r.query, limit + 4)
        .then((found) => {
          items = found.length
            ? found.map((f) => ({ tag: f.tag, cn: `${danbooru.countText(f.count)} 张${f.matched ? ` · ${f.matched}` : ''}`, db: true, dbcat: f.category }))
            : [];
          if (!found.length) toast('Danbooru 上没找到');
          active = -1;
          render();
        })
        .catch((e) => {
          r.loading = false;
          render();
          toast(e.message, 'error');
        });
      return;
    }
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
      const top = extra ? extra(seg) : [];
      const seen = new Set(top.map((r) => r.tag.toLowerCase()));
      items = [...top, ...dict.search(seg, { limit }).filter((r) => !seen.has(r.tag.replace(/_/g, ' ').toLowerCase()))].slice(0, limit);
      if (danbooru.enabled() && seg.length >= 2) items.push({ dbsearch: true, query: seg, tag: '' });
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

// only one box can be picking tags at a time; this closes the one that is
let closeOtherPicking = null;

/**
 * opts: { title, get, set, allowRandom, extraTools, placeholder, badge,
 *         modeKey: which box this is ('base', 'negative', 'char:<id>', …); each box keeps its own text / tag display,
 *         model: () => the model id (for V5 control tags), controls: offer the V5 control-tag picker in this box }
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
    if (sel) exitSelect({ quiet: true });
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
        opts.controls === 'button' && isV5(opts.model?.()) ? h('button.pos-btn.v5-btn', { type: 'button', onclick: () => controlSheet(), title: 'V5 控制词' }, 'V5') : null,
        iconBtn(mode === 'chips' ? 'ri-text' : 'ri-price-tag-3-line', toggleMode, {
          title: mode === 'chips' ? '切换为文本' : '切换为 Tag',
        }),
        iconBtn('ri-more-2-fill', () => moreMenu(), { title: '更多' }),
      ),
    );
  }

  async function moreMenu() {
    const options = [];
    if (currentMode() === 'chips' && chips.length) options.push({ value: 'select', label: '选择多个 Tag', hint: '一起移动、复制或删除', icon: 'ri-checkbox-multiple-line' });
    const dupes = [...findDuplicates(parseChips(opts.get())).values()].filter((x) => x.removable).length;
    if (dupes) options.push({ value: 'dedupe', label: `去掉重复的 Tag（${dupes} 个）`, icon: 'ri-filter-off-line' });
    if (opts.controls) options.push({ value: 'controls', label: 'V5 控制词…', hint: '复杂度、透明背景、年代感、视觉小说素材', icon: 'ri-equalizer-line' });
    options.push(
      { value: 'copy', label: '复制这一段', icon: 'ri-file-copy-line' },
      { value: 'paste', label: '粘贴到末尾', icon: 'ri-clipboard-line' },
      { value: 'replace', label: '用剪贴板替换', icon: 'ri-exchange-line' },
      { value: 'material', label: '插入素材片段', icon: 'ri-bookmark-3-line' },
      { value: 'save', label: '存为素材片段', icon: 'ri-bookmark-line' },
    );
    if (opts.allowRandom) options.push({ value: 'random', label: '插入随机块', icon: 'ri-dice-line' });
    options.push({ value: 'clear', label: '清空', icon: 'ri-delete-bin-line' });
    const v = await choose(opts.title, options);
    const text = opts.get();
    if (v === 'select') {
      enterSelect();
    } else if (v === 'dedupe') {
      dedupe();
    } else if (v === 'controls') {
      controlSheet();
    } else if (v === 'copy') {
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
    const ctl = chip.kind === 'tag' ? matchControl(chip.text) : null;
    const dupe = findDuplicates(chips).get(index);
    const setText = (t) => {
      input.value = t;
      input.dispatchEvent(new Event('input'));
    };
    const ctlBox = ctl
      ? h(
          'div.ctl-box',
          {},
          h('div.ctl-head', {}, h('span.chip-v5', {}, 'V5'), `控制词 · ${ctl.name}`),
          h('div.help', {}, ctl.item.help + (isV5(opts.model?.()) ? '' : '。当前模型不是 V5，这个词不会起作用。')),
          ctl.group.exclusive
            ? h(
                'div.quick-weights',
                {},
                ctl.group.items.map((it) =>
                  h('button.mini' + (normControl(it.tag) === normControl(input.value) ? '.on' : ''), { type: 'button', onclick: (e) => {
                    setText(it.tag);
                    e.currentTarget.parentElement.querySelectorAll('.mini').forEach((b) => b.classList.toggle('on', b === e.currentTarget));
                  } }, it.short),
                ),
              )
            : null,
          ctl.nonstandard ? btn('改成官方写法', () => setText(ctl.item.tag), { iconName: 'ri-check-line', cls: 'ghost small' }) : null,
        )
      : null;
    const dbBox = chip.kind === 'tag' && !ctl && danbooru.enabled() ? h('div.db-box') : null;
    const drawDb = () => {
      if (!dbBox) return;
      const t = firstPart(chip);
      const info = danbooru.cached(t);
      const names = h('div.db-names');
      dbBox.replaceChildren(
        h('div.db-line', {}, icon('ri-global-line'), ' ', info ? danbooru.describe(info) : 'Danbooru：还没查过',
          !info
            ? btn('查一下', async () => {
                try {
                  await danbooru.lookupTags([t]);
                  drawDb();
                } catch (e) {
                  toast(e.message, 'error');
                }
              }, { cls: 'ghost small' })
            : info && !info.missing && [1, 3, 4].includes(info.category)
              ? btn('看别名', async (e) => {
                  e.currentTarget.disabled = true;
                  try {
                    const list = await danbooru.otherNames(t);
                    names.replaceChildren(
                      ...(list.length
                        ? [h('div.help', {}, '点一个设为译文：'), h('div.db-name-list', {}, list.slice(0, 16).map((n) => h('button.mini', { type: 'button', onclick: async () => {
                            await dict.setUser(t, n, danbooru.TO_DICT_CAT[info.category] ?? 0);
                            tr.textContent = translateChip(chip) || n;
                            toast(`已把「${n}」设为译文`);
                            renderBody();
                          } }, n)))]
                        : [h('div.help', {}, 'Danbooru 的说明页里没有别名')]),
                    );
                  } catch (err) {
                    toast(err.message, 'error');
                  }
                }, { cls: 'ghost small' })
              : null,
        ),
        names,
      );
    };
    drawDb();
    const content = h(
      'div.chip-editor',
      {},
      ctlBox,
      dupe ? h('div.warn-line', {}, icon('ri-file-copy-2-line'), ` 和第 ${dupe.of + 1} 个「${chips[dupe.of].text}」重复${dupe.removable ? '' : '（权重不同）'}`) : null,
      input,
      tr,
      dbBox,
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
      chips.length > 1 ? h('div.help.chip-drag-hint', {}, icon('ri-drag-move-2-line'), ' 长按 Tag 可以直接拖到想要的位置；长按后原地松手可以多选，多选时横着滑过 Tag 能连着选，按住选中 Tag 右侧的 ⠿ 可以一起拖动') : null,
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

  // ---------- duplicates ----------
  function dedupe() {
    const before = opts.get();
    const r = removeDuplicates(parseChips(before));
    if (!r.removed) return toast(r.kept ? `${r.kept} 个重复的 Tag 权重不同，没有去掉` : '没有重复的 Tag');
    if (sel) exitSelect({ quiet: true });
    opts.set(chipsToString(r.chips));
    refresh();
    const after = opts.get();
    toast(`去掉了 ${r.removed} 个重复的 Tag${r.kept ? `，${r.kept} 个权重不同的留着` : ''}`, '', {
      action: '撤销',
      onAction: () => {
        if (opts.get() !== after) return toast('这段提示词已经改过，没法撤销了');
        opts.set(before);
        refresh();
      },
    });
  }

  /** Small notes under the box: duplicates, V5 control-tag problems, and the category legend. */
  function notesFor(list, { legend = false } = {}) {
    const out = [];
    const d = findDuplicates(list);
    if (d.size) {
      const removable = [...d.values()].filter((x) => x.removable).length;
      out.push(
        h(
          'div.pe-note.dupe-note',
          {},
          icon('ri-file-copy-2-line'),
          `有 ${d.size} 个重复的 Tag${removable < d.size ? `（${d.size - removable} 个权重不同）` : ''}`,
          removable ? h('button.pe-note-act', { type: 'button', onclick: () => dedupe() }, '去掉重复的') : null,
        ),
      );
    }
    if (danbooru.enabled()) {
      const unknown = list.filter(unknownTag);
      const notAsked = unknown.filter((c) => !danbooru.cached(firstPart(c)));
      const missing = unknown.filter((c) => danbooru.cached(firstPart(c))?.missing);
      const old = unknown.filter((c) => danbooru.cached(firstPart(c))?.deprecated);
      if (notAsked.length)
        out.push(h('div.pe-note.db-note', {}, icon('ri-global-line'), `${notAsked.length} 个 Tag 词典里没有`, h('button.pe-note-act', { type: 'button', onclick: () => lookupUnknown() }, '查 Danbooru')));
      if (missing.length)
        out.push(h('div.pe-note.warn', {}, icon('ri-question-line'), `Danbooru 上没有：${missing.slice(0, 3).map((c) => c.text).join('、')}${missing.length > 3 ? ` 等 ${missing.length} 个` : ''}（可能拼错了）`));
      if (old.length) out.push(h('div.pe-note.warn', {}, icon('ri-history-line'), `已弃用：${old.slice(0, 3).map((c) => c.text).join('、')}`));
    }
    const texts = list.map((c) => (c.kind === 'tag' ? c.text : ''));
    const clash = controlConflicts(texts);
    if (clash.size) for (const g of new Set(clash.values())) out.push(h('div.pe-note.warn', {}, icon('ri-error-warning-line'), `写了两档${g.label}，只留一个`));
    const model = opts.model?.();
    if (model && !isV5(model) && texts.some((t) => matchControl(t)))
      out.push(h('div.pe-note.warn', {}, icon('ri-information-line'), `V5 控制词只对 V5 有效，${MODELS[model]?.name || '当前模型'}会当普通 Tag`));
    if (legend && state.settings.tagColors !== false) {
      const counts = new Map();
      for (const c of list) {
        const cat = chipCategory(c);
        if (cat) counts.set(cat, (counts.get(cat) || 0) + 1);
      }
      if (counts.size)
        out.push(
          h(
            'div.cat-legend',
            {},
            [...counts.entries()]
              .sort((a, b) => a[0] - b[0])
              .map(([cat, n]) =>
                h(
                  'button.cat-pill.cat-' + cat + (root.dataset.hl === String(cat) ? '.on' : ''),
                  {
                    type: 'button',
                    onclick: () => {
                      if (root.dataset.hl === String(cat)) delete root.dataset.hl;
                      else root.dataset.hl = String(cat);
                      root.querySelectorAll('.cat-pill').forEach((b) => b.classList.toggle('on', b.classList.contains('cat-' + root.dataset.hl)));
                    },
                  },
                  h('i.cat-dot'),
                  `${dict.CATEGORIES[cat]?.[1] || ''} ${n}`,
                ),
              ),
          ),
        );
    }
    return out.length ? h('div.pe-notes', {}, out) : null;
  }

  // ---------- V5 control tags ----------
  function controlSheet() {
    const list = h('div.ctl-groups');
    const help = h('div.help.ctl-help', {}, '点一下加上，再点一下去掉。复杂度和年代感只能选一档，点别的直接替换。');
    const has = (tag) => parseChips(opts.get()).some((c) => c.kind === 'tag' && normControl(c.text) === normControl(tag));
    const draw = () =>
      list.replaceChildren(
        ...CONTROL_GROUPS.map((g) =>
          h(
            'div.ctl-group',
            {},
            h('div.ctl-label', {}, g.label, g.exclusive ? h('span.muted', {}, ' · 选一档') : null),
            h(
              'div.ctl-opts',
              {},
              g.items.map((it) =>
                h(
                  'button.ctl-opt' + (has(it.tag) ? '.on' : ''),
                  {
                    type: 'button',
                    title: it.help,
                    onclick: () => {
                      toggleControl(g, it);
                      help.textContent = `${it.tag}：${it.help}`;
                      draw();
                    },
                  },
                  h('span', {}, it.short),
                  h('small', {}, it.tag),
                ),
              ),
            ),
          ),
        ),
      );
    function toggleControl(g, it) {
      if (currentMode() === 'text') chips = parseChips(opts.get());
      const mine = (c) => c.kind === 'tag' && normControl(c.text) === normControl(it.tag);
      if (chips.some(mine)) return commit(chips.filter((c) => !mine(c)));
      const sameGroup = (c) => c.kind === 'tag' && g.exclusive && matchControl(c.text)?.group === g;
      const at = chips.findIndex(sameGroup);
      const next = chips.filter((c) => !sameGroup(c));
      // a replaced level keeps its place; new ones go to the end (where complexity usually sits)
      if (at >= 0) next.splice(Math.min(at, next.length), 0, makeChip(it.tag));
      else {
        const textAt = next.findIndex((c) => c.kind === 'text');
        next.splice(textAt >= 0 ? textAt : next.length, 0, makeChip(it.tag));
      }
      commit(next);
    }
    draw();
    sheet({
      title: 'V5 控制词',
      content: h('div', {}, isV5(opts.model?.()) ? null : h('div.warn-line', {}, icon('ri-information-line'), ' 当前模型不是 V5，这些词不会起作用。'), list, help),
      actions: [{ label: '完成', cls: 'primary' }],
    });
  }

  function chipCategory(c) {
    if (c.kind !== 'tag' || matchControl(c.text)) return 0;
    const first = firstPart(c);
    const known = dict.lookup(first)?.cat;
    if (known) return known;
    const info = danbooru.cached(first);
    return (info && danbooru.TO_DICT_CAT[info.category]) || 0;
  }

  async function lookupUnknown() {
    const list = chips.filter((c) => unknownTag(c) && !danbooru.cached(firstPart(c))).map(firstPart);
    if (!list.length) return;
    toast(`正在查 Danbooru（${list.length} 个）…`);
    try {
      const found = await danbooru.lookupTags(list);
      const missing = [...found.values()].filter((x) => x.missing).length;
      toast(missing ? `查完了：${missing} 个在 Danbooru 上找不到，已标出来` : '查完了，这些 Tag 在 Danbooru 上都有');
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  // ---------- picking several tags: move, copy or delete them together ----------
  let sel = null; // indexes of the picked tags, while picking
  let selBar = null;
  let selRelease = null;
  const picked = () => [...sel].sort((a, b) => a - b);

  function enterSelect(first = []) {
    if (disposed || currentMode() !== 'chips' || sel) return;
    if (closeOtherPicking) closeOtherPicking();
    closeOtherPicking = exitSelect;
    addInput?.blur();
    sel = new Set(first);
    root.classList.add('selecting');
    // in a page the bar takes the generate bar's place; in an overlay (局部重绘, a sheet) it floats at the bottom of it
    const host = root.closest('.view');
    selBar = h('div.sel-bar.tag-sel-bar.show' + (host ? '' : '.fixed'));
    (host || root.closest('.inpaint-layer, .sheet-layer') || document.body).append(selBar);
    host?.classList.add('tag-selecting');
    selRelease = pushBack(() => exitSelect());
    renderBody();
    // the tip once; who saw 1.7.3's swipe tip hears only about the handle, which is new in 1.7.4
    const tip = !state.settings.hintSwipePick
      ? '小技巧：横着滑过 Tag 可以一口气选中一串；按住选中 Tag 右侧的 ⠿ 可以一起拖动'
      : !state.settings.hintGripMove
        ? '多选时，按住选中 Tag 右侧的 ⠿ 才会一起拖动；在 Tag 上滑动只会选取'
        : '';
    if (tip && chips.length > 2) {
      toast(tip);
      saveSettings({ hintSwipePick: true, hintGripMove: true });
    }
  }

  function exitSelect({ quiet = false } = {}) {
    if (!sel) return;
    swipeStop();
    sel = null;
    if (closeOtherPicking === exitSelect) closeOtherPicking = null;
    selBar.parentElement?.classList.remove('tag-selecting');
    selBar.remove();
    selBar = null;
    selRelease();
    selRelease = null;
    root.classList.remove('selecting', 'all-picked');
    if (!quiet) renderBody();
  }

  function renderSelBar() {
    if (!selBar) return;
    const n = sel.size;
    const all = n > 0 && n === chips.length;
    root.classList.toggle('all-picked', all); // nothing left to move them around: no handles
    const act = (iconName, label, fn, { danger = false, always = false } = {}) =>
      h('button.sel-act' + (danger ? '.danger' : ''), { type: 'button', title: label, disabled: !always && !n, onclick: fn }, icon(iconName), h('span', {}, label));
    selBar.replaceChildren(
      iconBtn('ri-close-line', () => exitSelect(), { title: '退出多选' }),
      h('span.sel-count', {}, `已选 ${n}`),
      h('div.spacer'),
      act(all ? 'ri-checkbox-indeterminate-line' : 'ri-checkbox-multiple-line', all ? '全不选' : '全选', toggleAll, { always: true }),
      act('ri-skip-left-line', '最前', () => moveGroup('front')),
      act('ri-skip-right-line', '最后', () => moveGroup('end')),
      act('ri-file-copy-line', '复制', copyPicked),
      act('ri-bookmark-line', '存片段', savePicked),
      act('ri-delete-bin-line', '删除', deletePicked, { danger: true }),
    );
  }

  function paintPicks() {
    body.querySelectorAll(':scope > .chips > .chip').forEach((c) => c.classList.toggle('picked', !!sel?.has(Number(c.dataset.i))));
    renderSelBar();
  }

  function togglePick(i) {
    if (sel.has(i)) sel.delete(i);
    else sel.add(i);
    paintPicks();
  }

  function toggleAll() {
    sel = sel.size === chips.length ? new Set() : new Set(chips.map((_, k) => k));
    paintPicks();
  }

  /** Commits a new order (old indexes) and keeps the same tags picked. */
  function commitOrder(order) {
    if (sel) sel = new Set(order.map((v, k) => (sel.has(v) ? k : -1)).filter((k) => k >= 0));
    commit(order.map((k) => chips[k]));
  }

  function moveGroup(where) {
    const g = picked();
    if (!g.length) return;
    const rest = chips.map((_, k) => k).filter((k) => !sel.has(k));
    const order = where === 'front' ? [...g, ...rest] : [...rest, ...g];
    if (order.every((v, k) => v === k)) return toast(where === 'front' ? '已经在最前面了' : '已经在最后面了');
    commitOrder(order);
  }

  async function copyPicked() {
    const g = picked();
    if (!g.length) return;
    await copyText(chipsToString(g.map((k) => chips[k])));
    toast(`已复制 ${g.length} 个 Tag`);
  }

  /** Saves just the picked tags (weights and all) as a 素材片段. */
  async function savePicked() {
    const g = picked();
    if (!g.length) return;
    const list = g.map((k) => chips[k]);
    const label = (c) => translateChip(c).split('，')[0] || c.text;
    const guess = list.slice(0, 2).map(label).join('、') + (list.length > 2 ? ` 等 ${list.length} 个` : '');
    const name = await promptDialog(`存为素材片段（${list.length} 个 Tag）`, guess.slice(0, 40));
    if (!name?.trim()) return;
    await saveMaterial({ kind: 'snippet', name: name.trim(), text: chipsToString(list) });
    toast(`已存为素材片段「${name.trim()}」`, '', { action: '去看看', onAction: () => emit('navigate', 'materials') });
  }

  function deletePicked() {
    const g = picked();
    if (!g.length) return;
    const before = opts.get();
    const next = chips.filter((_, k) => !sel.has(k));
    exitSelect({ quiet: true });
    commit(next);
    const after = opts.get();
    toast(`已删除 ${g.length} 个 Tag`, '', {
      action: '撤销',
      onAction: () => {
        if (opts.get() !== after) return toast('这段提示词已经改过，没法撤销了');
        opts.set(before);
        refresh();
      },
    });
  }

  // ---------- long press a tag, then drag it (and the other picked tags) to a new place ----------
  const LIFT = 22; // the picked-up tag floats a little above the finger so it stays visible
  let rd = null;
  let disposed = false; // set when the box is taken down; a press still under way on it then does nothing

  /** The tag element on screen now for el: el itself, or the one that took its place in a redraw. */
  function liveChip(el) {
    if (disposed) return null; // this box was taken down (and maybe replaced) while the tag was held
    if (el.isConnected) return el;
    const now = body.querySelector(`:scope > .chips > .chip[data-i="${el.dataset.i}"]`);
    const text = (c) => c?.querySelector('.chip-main')?.textContent;
    return now && text(now) === text(el) ? now : null;
  }

  function startReorder(el0, p, lp) {
    if (rd) {
      if (rd.lp.dragging) return false; // another finger is carrying tags
      endReorder(false); // left over from a drag whose end never came
    }
    const el = liveChip(el0);
    const wrap = el?.parentElement;
    if (!wrap) return false;
    const i = Number(el.dataset.i);
    if (sel && !sel.has(i)) {
      sel.add(i);
      paintPicks();
    }
    const group = sel ? picked() : [i];
    if (group.length >= chips.length) {
      // nothing else to move around: a long press just starts picking
      if (sel) return false;
      enterSelect([i]);
      return null;
    }
    const r = el.getBoundingClientRect();
    if (group.length > 1) el.append(h('span.chip-count', {}, String(group.length)));
    const ghost = el.cloneNode(true);
    ghost.classList.add('chip-ghost');
    if (group.length > 1) ghost.classList.add('stack');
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
      cover: coverTop(),
      lockUntil: 0,
      raf: 0,
      release: pushBack(() => lp.cancel()),
      lp,
      i,
      group,
      sx: p.x,
      sy: p.y,
      moved: false,
    };
    // the other picked tags fold into the one being carried
    if (group.length > 1)
      flip(() => wrap.querySelectorAll(':scope > .chip').forEach((c) => c !== el && sel.has(Number(c.dataset.i)) && c.classList.add('chip-gone')));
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
    if (!rd.moved && Math.hypot(x - rd.sx, y - rd.sy) > 12) rd.moved = true;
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
    const others = [...wrap.querySelectorAll(':scope > .chip')].filter((c) => c !== el && !c.classList.contains('chip-gone'));
    const nextShown = (n) => {
      let x = n.nextElementSibling;
      while (x && x.classList.contains('chip-gone')) x = x.nextElementSibling;
      return x;
    };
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
    let ref = after ? nextShown(best) : best;
    if (cy > lowest + 4) ref = addWrap; // below every tag: to the end
    if (ref === el || nextShown(el) === ref) return;
    flip(() => wrap.insertBefore(el, ref));
    rd.lockUntil = performance.now() + 60;
  }

  /** Slides the other tags from where they were to where they are now. */
  function flip(mutate) {
    const els = [...rd.wrap.querySelectorAll(':scope > .chip')].filter((c) => c !== rd.el);
    const before = new Map(els.map((c) => [c, c.getBoundingClientRect()]));
    mutate();
    for (const c of els) {
      if (c.classList.contains('chip-gone')) continue;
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
    if (edgeScroll(rd.scroller, rd.y, 0, rd.cover)) placeHolder();
    rd.raf = requestAnimationFrame(autoScroll);
  }

  function endReorder(dropped) {
    if (!rd) return;
    const { el, wrap, ghost, group, moved, i } = rd;
    cancelAnimationFrame(rd.raf);
    ghost.remove();
    rd.release();
    rd = null;
    el.classList.remove('chip-placeholder');
    root.classList.remove('reordering');
    if (disposed) return;
    if (!el.isConnected) return renderBody();
    const order = [];
    for (const c of wrap.querySelectorAll(':scope > .chip')) {
      if (c === el) order.push(...group);
      else if (!c.classList.contains('chip-gone')) order.push(Number(c.dataset.i));
    }
    // held, then let go without moving: start picking with this tag
    if (dropped && !moved) {
      unfold(wrap, el);
      if (!sel) enterSelect([i]);
      return;
    }
    // cancelled, or nothing changed: put the tags back as they were. They stay the same elements, so a
    // press that has already begun on one of them (the one that ended a lost drag) still works.
    if (!dropped || order.length !== chips.length || order.every((v, k) => v === k)) return unfold(wrap, el);
    commitOrder(order);
  }

  /** Undoes what carrying a tag did to the row: the carried tag back in its place, the others shown again. */
  function unfold(wrap, el) {
    el.querySelector(':scope > .chip-count')?.remove();
    const i = Number(el.dataset.i);
    let next = null;
    for (const c of wrap.querySelectorAll(':scope > .chip')) {
      c.classList.remove('chip-gone');
      c.style.transition = '';
      c.style.transform = '';
      if (!next && c !== el && Number(c.dataset.i) > i) next = c;
    }
    wrap.insertBefore(el, next || (addWrap?.parentNode === wrap ? addWrap : null));
  }

  // ---------- while picking: swipe sideways over the tags to pick (or unpick) a run of them ----------
  // As in a phone's photo gallery: the run goes from the tag the finger started on to the one under it
  // now, in prompt order, so going on to the next line takes the rest of this line too, and going back
  // gives the tags back their state. Starting on an unpicked tag picks, on a picked one unpicks.
  // A swipe that starts up or down still scrolls, and holding still still picks the tags up to move them.
  const SWIPE_SLOP = 10;
  let sw = null;

  /** Where a bar floating over the bottom of the page (the generate bar, the picking bar) begins. */
  function coverTop() {
    let top = innerHeight;
    for (const b of [selBar, root.closest('.view')?.querySelector(':scope > .gen-bar')]) {
      if (!b?.isConnected || getComputedStyle(b).visibility === 'hidden') continue;
      const r = b.getBoundingClientRect();
      if (r.height) top = Math.min(top, r.top);
    }
    return top;
  }

  /**
   * Scrolls sc a little when y is near its top or bottom edge (dir: -1 only up, 1 only down). True if it moved.
   * The bottom edge is where a floating bottom bar starts, so the finger need not go onto the bar.
   */
  function edgeScroll(sc, y, dir = 0, cover = innerHeight) {
    const page = sc === document.scrollingElement || sc === document.documentElement;
    const r = page ? { top: 0, bottom: innerHeight } : sc.getBoundingClientRect();
    const top = Math.max(r.top, 0);
    const bottom = Math.min(r.bottom, innerHeight, cover);
    const zone = 70;
    let v = 0;
    if (y < top + zone && dir <= 0) v = -((top + zone - y) / zone) * 16;
    else if (y > bottom - zone && dir >= 0) v = ((y - (bottom - zone)) / zone) * 16;
    if (!v) return false;
    const was = sc.scrollTop;
    sc.scrollTop += Math.max(-18, Math.min(18, v));
    return sc.scrollTop !== was;
  }

  /** The tag at a point, or the nearest one: the nearest line first, then the nearest tag in it. */
  function chipIndexAt(wrap, x, y) {
    let best = -1;
    let bestD = Infinity;
    for (const c of wrap.querySelectorAll(':scope > .chip')) {
      const b = c.getBoundingClientRect();
      if (!b.width) continue;
      const ddx = x < b.left ? b.left - x : x > b.right ? x - b.right : 0;
      const ddy = y < b.top ? b.top - y : y > b.bottom ? y - b.bottom : 0;
      const d = ddy * 1000 + ddx;
      if (d < bestD) {
        bestD = d;
        best = Number(c.dataset.i);
      }
    }
    return best;
  }

  /** True when a first finger came down on the handle of a picked tag (its right end, see .chip-grip). */
  const GRIP_W = 24;
  function onGrip(chipEl, e) {
    if (!sel || sw || e.isPrimary === false || !chipEl.classList.contains('picked') || root.classList.contains('all-picked')) return false;
    const r = chipEl.getBoundingClientRect();
    return e.clientX >= r.right - GRIP_W && e.clientX <= r.right + 2 && e.clientY >= r.top - 2 && e.clientY <= r.bottom + 2;
  }

  function swipeStart(wrap, e) {
    if (!sel || rd || sw || e.button > 0 || e.isPrimary === false) return;
    const c = e.target.closest?.('.chip');
    if (c && onGrip(c, e)) return; // that carries the picked tags instead
    sw = { wrap, id: e.pointerId, x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, active: false };
    // a tap or swipe on the tags is a press under way as well: redraws wait for it, and a new gesture
    // (or leaving the app) ends it as a cancelled swipe would, if its own end never came
    sw.done = holdPress(swipeStop); // (its end was lost: keep the picks the user saw)
    window.addEventListener('pointermove', swipeMove, true);
    window.addEventListener('pointerup', swipeEnd, true);
    window.addEventListener('pointercancel', swipeEnd, true);
  }

  function swipeMove(e) {
    if (!sw || e.pointerId !== sw.id) return;
    if (!sel || rd || !sw.wrap.isConnected) return swipeStop();
    sw.lx = e.clientX;
    sw.ly = e.clientY;
    if (!sw.active) {
      const dx = e.clientX - sw.x;
      const dy = e.clientY - sw.y;
      if (Math.hypot(dx, dy) <= SWIPE_SLOP) return;
      if (Math.abs(dy) >= Math.abs(dx)) return swipeStop(); // up or down: that is scrolling
      if (Math.abs(dx) < Math.abs(dy) * 1.3) return; // too slanted to tell yet
      const from = chipIndexAt(sw.wrap, sw.x, sw.y);
      if (from < 0) return swipeStop();
      Object.assign(sw, { active: true, from, to: -1, base: new Set(sel), on: !sel.has(from), tick: 0 });
      sw.scroller = scrollParent(sw.wrap);
      sw.cover = coverTop();
      root.classList.add('swiping');
      guardNextClick(); // the tag the finger lifts on must not toggle back
      sw.raf = requestAnimationFrame(swipeScroll);
    }
    swipeTo(chipIndexAt(sw.wrap, sw.lx, sw.ly));
  }

  function swipeTo(to) {
    if (!sw?.active || to < 0 || to === sw.to) return;
    sw.to = to;
    const lo = Math.min(sw.from, to);
    const hi = Math.max(sw.from, to);
    const next = new Set(sw.base);
    for (let k = lo; k <= hi && k < chips.length; k++) {
      if (sw.on) next.add(k);
      else next.delete(k);
    }
    const changed = next.size !== sel.size || [...next].some((k) => !sel.has(k));
    sel = next;
    if (!changed) return;
    paintPicks();
    const now = performance.now();
    if (now - sw.tick > 35) {
      sw.tick = now;
      hapticTick();
    }
  }

  /** Near the top or bottom edge the page scrolls on, but only once the finger has headed that way. */
  function swipeScroll() {
    if (!sw?.active) return;
    const dir = sw.ly > sw.y + 16 ? 1 : sw.ly < sw.y - 16 ? -1 : null;
    if (dir !== null && edgeScroll(sw.scroller, sw.ly, dir, sw.cover)) {
      sw.to = -1; // the tags moved under the finger
      swipeTo(chipIndexAt(sw.wrap, sw.lx, sw.ly));
    }
    sw.raf = requestAnimationFrame(swipeScroll);
  }

  function swipeEnd(e) {
    if (!sw || e.pointerId !== sw.id) return;
    // a cancelled swipe (the browser or the system took the gesture) leaves the picks as they were
    if (e.type === 'pointercancel' && sw.active && sel) {
      sel = sw.base;
      paintPicks();
    }
    swipeStop();
  }

  function swipeStop() {
    if (!sw) return;
    const { done, raf } = sw;
    cancelAnimationFrame(raf);
    window.removeEventListener('pointermove', swipeMove, true);
    window.removeEventListener('pointerup', swipeEnd, true);
    window.removeEventListener('pointercancel', swipeEnd, true);
    root.classList.remove('swiping');
    sw = null;
    done?.(); // last: it may run redraws that were waiting for this swipe
  }

  function renderBody() {
    if (rd) {
      endReorder(false);
      if (rd) return; // could not be ended: another finger is still carrying tags
    }
    renderHead();
    if (currentMode() === 'text') {
      if (sel) exitSelect({ quiet: true });
      const ta = h('textarea.input.pe-text', { value: opts.get(), rows: 4, placeholder: opts.placeholder || '' });
      const grow = () => {
        ta.style.height = 'auto';
        ta.style.height = Math.min(window.innerHeight * 0.6, ta.scrollHeight + 2) + 'px';
      };
      const notesBox = h('div.pe-notes-wrap');
      const drawNotes = () => notesBox.replaceChildren(notesFor(chips) || '');
      let notesTimer;
      ta.addEventListener('input', () => {
        opts.set(ta.value);
        chips = parseChips(ta.value);
        grow();
        clearTimeout(notesTimer);
        notesTimer = setTimeout(drawNotes, 300);
      });
      drawNotes();
      body.replaceChildren(ta, notesBox);
      requestAnimationFrame(grow);
      return;
    }
    const showTr = state.settings.showTranslation;
    const colors = state.settings.tagColors !== false;
    const dupes = findDuplicates(chips);
    const clash = controlConflicts(chips.map((c) => (c.kind === 'tag' ? c.text : '')));
    const v5 = isV5(opts.model?.());
    const addWrap = ensureAdd();
    let wrap = body.querySelector(':scope > .chips');
    if (!wrap) {
      wrap = h('div.chips');
      const w = wrap;
      w.addEventListener('pointerdown', (e) => swipeStart(w, e));
      // belt and braces: a sideways swipe that picks tags never scrolls the page
      w.addEventListener('touchmove', (e) => sw?.active && e.cancelable && e.preventDefault(), { passive: false });
      body.replaceChildren(wrap);
    }
    for (const old of [...wrap.children]) if (old !== addWrap) old.remove();
    if (addWrap.parentNode !== wrap) wrap.append(addWrap);
    chips.forEach((chip, i) => {
      const ctl = chip.kind === 'tag' ? matchControl(chip.text) : null;
      const tr = showTr || ctl ? translateChip(chip) : '';
      let cls =
        chip.kind === 'random' ? '.random' : chip.kind === 'text' ? '.textblock' : chip.weight > 1.001 ? '.up' : chip.weight < 0.999 ? '.down' : '';
      const dupe = dupes.get(i);
      if (dupe) cls += '.dupe' + (dupe.removable ? '' : '.dupe-w');
      if (ctl) cls += '.ctl' + (v5 ? '' : '.ctl-off') + (clash.has(i) ? '.ctl-clash' : '');
      const dbInfo = unknownTag(chip) ? danbooru.cached(firstPart(chip)) : null;
      if (dbInfo?.missing) cls += '.db-missing';
      else if (dbInfo?.deprecated) cls += '.db-deprecated';
      else if (colors && chip.kind === 'tag') {
        const cat = chipCategory(chip);
        if (cat) cls += '.cat-' + cat;
      }
      const el = h(
        'button.chip' + cls + (sel?.has(i) ? '.picked' : ''),
        {
          type: 'button',
          onclick: () => (sel ? togglePick(i) : chipSheet(i)),
          'data-i': String(i),
          title: dupe ? `和第 ${dupe.of + 1} 个重复` : ctl ? `V5 控制词：${ctl.name}` : '',
        },
        sel ? icon('ri-checkbox-circle-fill', 'chip-check') : null,
        chip.kind === 'random' ? icon('ri-dice-line') : null,
        h('span.chip-main', {}, ctl ? h('span.chip-v5', {}, 'V5') : null, chip.text),
        chip.kind === 'tag' && Math.abs(chip.weight - 1) > 0.001 ? h('span.chip-w', {}, fmtWeight(chip.weight)) : null,
        tr ? h('span.chip-sub', {}, tr) : null,
      );
      if (sel) {
        // While picking, the picked tags move only by their handle, at once, without holding first.
        // Anywhere else on a tag a swipe picks, so the two can no longer be mixed up. Where the finger
        // came down decides, not which element was hit: the browser moves a touch onto a small target
        // nearby, which would make the handle steal taps and swipes meant for the tag.
        el.append(h('span.chip-grip', { 'aria-hidden': 'true' }));
        const gp = longPress(el, {
          delay: 0,
          accept: (e) => onGrip(el, e),
          onLong: (p) => (sel?.has(i) ? startReorder(el, p, gp) : false),
          onMove: (x, y) => moveReorder(x, y),
          onEnd: (x, y, dropped) => endReorder(dropped),
        });
      } else {
        const lp = longPress(el, {
          onLong: (p) => startReorder(el, p, lp),
          onMove: (x, y) => moveReorder(x, y),
          onEnd: (x, y, dropped) => endReorder(dropped),
        });
      }
      wrap.insertBefore(el, addWrap);
    });
    addInput.placeholder = chips.length ? '添加…' : opts.placeholder || '输入英文 Tag 或中文搜索';
    body.querySelector(':scope > .pe-notes')?.remove();
    if (root.dataset.hl && !chips.some((c) => String(chipCategory(c)) === root.dataset.hl)) delete root.dataset.hl;
    const notes = notesFor(chips, { legend: colors && chips.length >= 3 });
    if (notes) body.append(notes);
    if (sel) {
      sel = new Set([...sel].filter((k) => k < chips.length));
      renderSelBar();
    }
    const list = addWrap.querySelector('.ac-list.show');
    if (list) positionAutocomplete(list);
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
    const list = autocomplete(
      add,
      (r) => {
        const before = add.value.split(/[,，]/).slice(0, -1).join(', ');
        addText([before, r.tag.replace(/_/g, ' ')].filter(Boolean).join(', '));
      },
      { extra: (seg) => (isV5(opts.model?.()) ? suggestControls(seg, 3) : []) },
    );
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
      // pressing a tag is what often takes the focus away: commit (and redraw the tags) only after that press
      setTimeout(
        () =>
          afterPress(() => {
            if (!disposed && add.isConnected && add.value.trim() && document.activeElement !== add) addText(add.value);
          }),
        200,
      );
    });
    addWrap = h('div.chip-add', {}, add, list);
    return addWrap;
  }

  function refresh() {
    const next = parseChips(opts.get());
    if (sel && chipsToString(next) !== chipsToString(chips)) exitSelect({ quiet: true }); // changed elsewhere
    chips = next;
    renderBody();
  }

  // re-render only when something this box shows has changed
  let seen = `${state.settings.promptMode}|${state.settings.showTranslation}|${state.settings.tagColors}|${state.settings.danbooru}`;
  // a lookup can come back while a tag is held: redraw once the finger is done with it
  const redrawForLookup = () => {
    if (!disposed && !rd && currentMode() === 'chips') renderBody();
  };
  const offs = [
    on('danbooru', () => afterPress(redrawForLookup)),
    on('settings', () => {
      const now = `${state.settings.promptMode}|${state.settings.showTranslation}|${state.settings.tagColors}|${state.settings.danbooru}`;
      if (now === seen) return;
      seen = now;
      localMode = null;
      renderBody();
    }),
  ];
  root.append(head, body);
  renderBody();
  root.refresh = refresh;
  root.dispose = () => {
    disposed = true;
    offs.forEach((f) => f());
    rd?.lp.cancel(); // ends the drag in longPress too, so nothing goes on waiting for that finger
    if (rd) endReorder(false);
    swipeStop();
    exitSelect({ quiet: true });
  };
  return root;
}
