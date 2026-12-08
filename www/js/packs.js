// Prompt packs: the positive prompt, negative prompt, characters and (optionally) parameters
// of one setup, saved together as one material. Any part can be left out when saving or applying.
import { h, icon, btn, sheet, toast, choose, segmented, field, confirmDialog } from './ui.js';
import * as store from './store.js';
import { state, replaceDraft, emit } from './store.js';
import { uid } from './db.js';
import { MODELS, SAMPLERS, QUALITY_LABEL, UC_LABEL, modelLosses, normalizeDraft } from './models.js';
import { chipsToString, mergeKey, mergePrompt, parseChips, promptTags } from './prompt.js';

const PARAM_KEYS = ['model', 'effort', 'width', 'height', 'steps', 'scale', 'rescale', 'sampler', 'noise', 'quality', 'uc', 'aiPositions'];

export function paramsOf(draft) {
  const p = {};
  for (const k of PARAM_KEYS) if (draft[k] !== undefined) p[k] = structuredClone(draft[k]);
  return p;
}

export function paramsText(p) {
  if (!p) return '';
  const caps = MODELS[p.model];
  const medium = caps?.effort && p.effort === 'Medium';
  return [
    caps ? caps.name + (medium ? ' Medium' : '') : p.model,
    p.width && p.height ? `${p.width}×${p.height}` : '',
    medium ? '' : p.steps ? `${p.steps} 步` : '',
    p.scale != null ? `CFG ${p.scale}` : '',
    medium ? '' : SAMPLERS.find(([id]) => id === p.sampler)?.[1] || '',
    p.quality ? `质量词${QUALITY_LABEL[p.quality] || ''}` : '',
    !medium && p.uc ? `负面预设${UC_LABEL[p.uc] || ''}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

export function packSummary(m) {
  const parts = [];
  if (m.prompt) parts.push('正面');
  if (m.negative) parts.push('负面');
  if (m.characters?.length) parts.push(`${m.characters.length} 个角色`);
  if (m.params) parts.push('参数');
  return parts.join(' · ') || '空组合';
}

const short = (t, n = 70) => {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
};

/** A row with a checkbox, used to pick which parts to save or apply. */
function checkRow({ label, hint, on = true, disabled = false, onChange }) {
  let value = on && !disabled;
  const box = h('span.check-box', {}, icon(value ? 'ri-checkbox-fill' : 'ri-checkbox-blank-line'));
  const row = h(
    'button.check-row' + (value ? '.on' : '') + (disabled ? '.disabled' : ''),
    { type: 'button', disabled, 'aria-pressed': String(value) },
    box,
    h('div.check-text', {}, h('div.check-label', {}, label), hint ? h('div.check-hint', {}, hint) : null),
  );
  row.addEventListener('click', () => {
    value = !value;
    row.classList.toggle('on', value);
    row.setAttribute('aria-pressed', String(value));
    box.replaceChildren(icon(value ? 'ri-checkbox-fill' : 'ri-checkbox-blank-line'));
    onChange?.(value);
  });
  row.isOn = () => value;
  return row;
}

function defaultName(draft) {
  const tags = promptTags(draft.prompt).filter((t) => !/^(\d\+?(girl|boy|other)s?|solo|multiple_(girls|boys))$/.test(t));
  const n = state.materials.filter((m) => m.kind === 'pack').length + 1;
  return tags.length ? tags.slice(0, 3).join(', ').replace(/_/g, ' ').slice(0, 40) : `组合 ${n}`;
}

/**
 * Saves (parts of) a draft as a pack. Resolves with the saved pack, or null when cancelled.
 * source: 'workbench' | 'image' (only changes the wording).
 */
export function savePackDialog(draft, { title = '打包存为组合' } = {}) {
  return new Promise((resolve) => {
    let saved = null;
    const d = structuredClone(draft);
    const name = h('input.input', { type: 'text', value: defaultName(d), placeholder: '组合名称' });
    const rows = [];
    const add = (key, opts) => {
      const r = checkRow(opts);
      r.dataset.part = key;
      rows.push([key, r]);
      return r;
    };
    const charRows = (d.characters || []).map((c, i) =>
      add(`char:${i}`, {
        label: `角色：${c.name || `角色 ${i + 1}`}`,
        hint: short(c.prompt) + (c.negative ? `　负面：${short(c.negative, 30)}` : ''),
        on: c.enabled !== false,
        disabled: !c.prompt?.trim() && !c.negative?.trim(),
      }),
    );
    const content = h(
      'div.pack-form',
      {},
      h('div.field', {}, h('label', {}, '名称'), name),
      h('div.field', {}, h('label', {}, '打包哪些部分')),
      h(
        'div.check-list',
        {},
        add('prompt', { label: '正面提示词', hint: short(d.prompt) || '（空）', disabled: !d.prompt?.trim() }),
        add('negative', { label: '负面提示词', hint: short(d.negative) || '（空）', disabled: !d.negative?.trim() }),
        ...charRows,
        add('params', { label: '参数', hint: paramsText(paramsOf(d)), on: false }),
      ),
      h('p.help', {}, '参数包括模型、尺寸、步数、CFG、采样器、质量词和负面预设，不包括参考图和 Seed。'),
    );
    sheet({
      title,
      content,
      full: true,
      actions: [
        { label: '取消', cls: 'ghost' },
        {
          label: '保存',
          cls: 'primary',
          icon: 'ri-inbox-archive-line',
          onClick: async () => {
            const pick = new Map(rows.map(([k, r]) => [k, r.isOn()]));
            const pack = {
              kind: 'pack',
              name: name.value.trim() || defaultName(d),
              prompt: pick.get('prompt') ? d.prompt.trim() : '',
              negative: pick.get('negative') ? d.negative.trim() : '',
              characters: (d.characters || [])
                .filter((_, i) => pick.get(`char:${i}`))
                .map((c) => ({ name: c.name || '', prompt: c.prompt || '', negative: c.negative || '', pos: c.pos || 'C3' })),
              params: pick.get('params') ? paramsOf(d) : null,
            };
            if (!pack.prompt && !pack.negative && !pack.characters.length && !pack.params) {
              toast('至少选一个部分');
              return false;
            }
            saved = await store.saveMaterial(pack);
            toast(`已存为组合「${pack.name}」`);
          },
        },
      ],
      onClose: () => resolve(saved),
    });
  });
}

/** Applies the chosen parts of a pack to the workbench draft. */
export function applyPack(pack, parts, mode = 'append') {
  const d = structuredClone(state.draft);
  const { dropped } = applyPackParts(d, {
    prompt: parts.prompt && pack.prompt,
    negative: parts.negative && pack.negative,
    characters: (pack.characters || []).filter((_, i) => parts[`char:${i}`]),
    params: parts.params && pack.params,
  }, mode);
  // a whole part replaced from elsewhere: the last 快速套用 no longer describes this draft
  if (mode === 'replace') delete d.quickApplyId;
  replaceDraft(normalizeDraft(d));
  pack.uses = (pack.uses || 0) + 1;
  store.saveMaterial(pack);
  return { dropped };
}

function applyPackParts(d, { prompt, negative, characters, params }, mode) {
  if (params) Object.assign(d, structuredClone(params));
  const caps = MODELS[d.model] || MODELS[state.draft.model];
  if (prompt) d.prompt = mode === 'replace' ? prompt : mergePrompt(d.prompt, prompt);
  if (negative) d.negative = mode === 'replace' ? negative : mergePrompt(d.negative, negative);
  let dropped = 0;
  const charIds = [];
  if (characters.length) {
    if (mode === 'replace') d.characters = [];
    for (const c of characters) {
      if (d.characters.length >= caps.maxCharacters) {
        dropped++;
        continue;
      }
      let id;
      do {
        id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
      } while (d.characters.some((character) => character.id === id));
      d.characters.push({ id, name: c.name, prompt: c.prompt, negative: c.negative, pos: c.pos || 'C3', enabled: true });
      charIds.push(id);
    }
  }
  if (d.characters.length > caps.maxCharacters) {
    dropped += d.characters.length - caps.maxCharacters;
    d.characters = d.characters.slice(0, caps.maxCharacters);
  }
  return { dropped, charIds };
}

function confirmPackModelLosses(draft, model) {
  const caps = MODELS[model];
  if (!caps || model === draft.model) return;
  const lost = modelLosses(draft, model);
  if (lost.length) return confirmDialog(`${caps.name} 不支持${lost.join('、')}，套用后会移除它们。`, { ok: '套用' });
}

export function applyPackDialog(pack) {
  const rows = [];
  const add = (key, opts) => {
    const r = checkRow(opts);
    r.dataset.part = key;
    rows.push([key, r]);
    return r;
  };
  let mode = 'append';
  const list = h(
    'div.check-list',
    {},
    pack.prompt ? add('prompt', { label: '正面提示词', hint: short(pack.prompt) }) : null,
    pack.negative ? add('negative', { label: '负面提示词', hint: short(pack.negative) }) : null,
    ...(pack.characters || []).map((c, i) => add(`char:${i}`, { label: `角色：${c.name || `角色 ${i + 1}`}`, hint: short(c.prompt) })),
    pack.params ? add('params', { label: '参数', hint: paramsText(pack.params) }) : null,
  );
  sheet({
    title: `使用「${pack.name}」`,
    full: true,
    content: h(
      'div.pack-form',
      {},
      h('div.field', {}, h('label', {}, '用哪些部分')),
      list,
      field('方式', segmented([['append', '追加'], ['replace', '替换']], mode, (v) => (mode = v), { small: true }), '追加：加在现有内容后面，重复的 tag 会跳过，角色加在后面。替换：选中的部分整段换掉。'),
    ),
    actions: [
      { label: '取消', cls: 'ghost' },
      {
        label: '用到工作台',
        cls: 'primary',
        icon: 'ri-check-line',
        onClick: async () => {
          const parts = Object.fromEntries(rows.map(([k, r]) => [k, r.isOn()]));
          if (!Object.values(parts).some(Boolean)) {
            toast('至少选一个部分');
            return false;
          }
          const confirmation = parts.params && confirmPackModelLosses(state.draft, pack.params?.model);
          if (confirmation && !(await confirmation)) return false;
          const { dropped } = applyPack(pack, parts, mode);
          toast(dropped ? `已使用；角色超过上限，${dropped} 个没有加入` : `已使用「${pack.name}」`);
          emit('navigate', 'workbench');
        },
      },
    ],
  });
}

function withoutAppliedChips(prompt, applied) {
  if (!applied) return prompt;
  const counts = new Map();
  for (const chip of parseChips(applied)) {
    const key = mergeKey(chip);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const chips = parseChips(prompt);
  const remaining = [];
  for (let i = chips.length - 1; i >= 0; i--) {
    const key = mergeKey(chips[i]);
    const count = counts.get(key) || 0;
    if (count > 0) counts.set(key, count - 1);
    else remaining.push(chips[i]);
  }
  return chips.length === remaining.length ? prompt : chipsToString(remaining.reverse());
}

/** The pieces of `addition` that `existing` did not have yet, i.e. what mergePrompt really adds. */
function addedBy(existing, addition) {
  const have = new Set(parseChips(existing).map(mergeKey));
  const added = [];
  for (const chip of parseChips(addition)) {
    const key = mergeKey(chip);
    if (have.has(key)) continue;
    have.add(key);
    added.push(chip);
  }
  return chipsToString(added);
}

function validQuickApplied() {
  const record = state.settings.quickApplied;
  return record?.id && state.draft.quickApplyId === record.id ? record : null;
}

function draftForQuickApply(mode) {
  const d = structuredClone(state.draft);
  const previous = mode === 'switch' && validQuickApplied();
  if (previous) {
    d.prompt = withoutAppliedChips(d.prompt, previous.prompt);
    d.negative = withoutAppliedChips(d.negative, previous.negative);
    const charIds = new Set(previous.charIds);
    d.characters = d.characters.filter((c) => !charIds.has(c.id));
  }
  return d;
}

function lastPackParams(selected) {
  for (let i = selected.length - 1; i >= 0; i--) {
    const m = selected[i];
    if (m.kind === 'pack' && m.params) return m.params;
  }
  return null;
}

/** Applies several materials in selection order. */
export function quickApply(ids, mode) {
  const materials = new Map(state.materials.map((m) => [m.id, m]));
  const selected = [...new Set(ids)]
    .map((id) => materials.get(id))
    .filter((m) => m?.kind === 'pack' || m?.kind === 'snippet');
  if (!selected.length) return { dropped: 0 };

  const combined = { prompt: '', negative: '', characters: [], params: lastPackParams(selected) };
  for (const m of selected) {
    combined.prompt = mergePrompt(combined.prompt, m.kind === 'snippet' ? m.text : m.prompt);
    if (m.kind === 'pack') {
      combined.negative = mergePrompt(combined.negative, m.negative);
      combined.characters.push(...(m.characters || []));
    }
  }

  const d = draftForQuickApply(mode);

  // remember only what this apply really put in: a tag the user already had stays theirs, so a later 切换 keeps it
  const put = (before, text) => (mode === 'replace' ? text : addedBy(before, text));
  const record = { prompt: put(d.prompt, combined.prompt), negative: put(d.negative, combined.negative) };
  const { dropped, charIds } = applyPackParts(d, combined, mode);
  d.quickApplyId = uid('qa_');
  replaceDraft(normalizeDraft(d));
  store.saveSettings({
    quickApplyMode: mode,
    quickApplied: {
      id: d.quickApplyId,
      ids: selected.map((m) => m.id),
      prompt: record.prompt,
      negative: record.negative,
      charIds,
      at: Date.now(),
    },
  });
  for (const m of selected) {
    m.uses = (m.uses || 0) + 1;
    store.saveMaterial(m);
  }
  return { dropped };
}

export function quickApplyDialog() {
  let mode = state.settings.quickApplyMode || 'switch';
  const current = new Set(validQuickApplied()?.ids);
  const selected = new Map();
  const group = (kind, title) => {
    const rows = state.materials
      .filter((m) => m.kind === kind)
      .sort((a, b) => (b.uses || 0) - (a.uses || 0) || b.createdAt - a.createdAt)
      .map((m) => {
        const inUse = current.has(m.id);
        const row = checkRow({
          label: [m.name, inUse ? h('span.qa-badge', {}, '在用') : null],
          hint: kind === 'pack' ? [packSummary(m), short(m.prompt)].filter(Boolean).join(' · ') : short(m.text),
          on: false,
          onChange: (on) => {
            if (on) selected.set(m.id, m);
            else selected.delete(m.id);
          },
        });
        row.dataset.id = m.id;
        row.classList.toggle('current', inUse);
        return row;
      });
    return rows.length ? h('section', {}, h('h3.qa-group-title', {}, title), h('div.check-list', {}, rows)) : null;
  };
  const hasMaterials = state.materials.some((m) => m.kind === 'pack' || m.kind === 'snippet');

  sheet({
    title: '快速套用',
    full: true,
    cls: 'quick-apply',
    content: (close) => h(
      'div.pack-form',
      {},
      field(
        '方式',
        segmented([['switch', '切换'], ['append', '追加'], ['replace', '替换']], mode, (v) => (mode = v)),
        [
          h('div', {}, '切换：去掉上一次用这里套上的内容，再放入新选的，你自己写的其他内容不动。参数不会还原。'),
          h('div', {}, '追加：加在现有内容后面，重复的 Tag 跳过。'),
          h('div', {}, '替换：选中内容里有的部分（正面、负面、角色、参数）整段换掉。'),
        ],
      ),
      hasMaterials
        ? [group('pack', '组合'), group('snippet', '片段')]
        : h(
            'div.empty.qa-empty',
            {},
            h('div', {}, '还没有组合或片段'),
            btn('去素材库', () => {
              close();
              emit('navigate', 'materials');
            }, { cls: 'ghost' }),
          ),
    ),
    actions: [
      { label: '取消', cls: 'ghost' },
      {
        label: '用到工作台',
        cls: 'primary',
        icon: 'ri-check-line',
        onClick: async (close) => {
          if (!selected.size) {
            toast('至少选一项');
            return false;
          }
          const chosen = [...selected.values()];
          const chosenMode = mode;
          const model = lastPackParams(chosen)?.model;
          if (model && model !== state.draft.model) {
            const confirmation = confirmPackModelLosses(draftForQuickApply(chosenMode), model);
            if (confirmation && !(await confirmation)) return false;
          }
          const previousDraft = structuredClone(state.draft);
          const previousApplied = state.settings.quickApplied;
          const { dropped } = quickApply(chosen.map((m) => m.id), chosenMode);
          const appliedDraft = JSON.stringify(state.draft);
          const names = chosen.map((m) => m.name).join('、');
          const verb = chosenMode === 'switch' ? '切换到' : chosenMode === 'append' ? '追加' : '替换为';
          close();
          emit('navigate', 'workbench');
          toast(`已${verb}「${names}」` + (dropped ? `；角色超过上限，${dropped} 个没有加入` : ''), '', {
            action: '撤销',
            onAction: () => {
              if (JSON.stringify(state.draft) !== appliedDraft) {
                toast('套用后又改过提示词，不能撤销了');
                return;
              }
              replaceDraft(previousDraft);
              store.saveSettings({ quickApplied: previousApplied });
            },
          });
        },
      },
    ],
  });
}

/** Full editor for a pack's contents. */
export function editPackDialog(pack) {
  const m = structuredClone(pack);
  const name = h('input.input', { type: 'text', value: m.name });
  const prompt = h('textarea.input', { rows: 4, value: m.prompt || '', placeholder: '正面提示词（可空）' });
  const negative = h('textarea.input', { rows: 3, value: m.negative || '', placeholder: '负面提示词（可空）' });
  const chars = h('div.pack-chars');
  const paramsBox = h('div.pack-params');
  function renderChars() {
    chars.replaceChildren(
      ...m.characters.map((c, i) => {
        const n = h('input.input', { type: 'text', value: c.name, placeholder: `角色 ${i + 1}` });
        const p = h('textarea.input', { rows: 3, value: c.prompt, placeholder: '角色提示词' });
        const ng = h('textarea.input', { rows: 2, value: c.negative, placeholder: '角色负面（可空）' });
        n.addEventListener('input', () => (c.name = n.value));
        p.addEventListener('input', () => (c.prompt = p.value));
        ng.addEventListener('input', () => (c.negative = ng.value));
        return h(
          'div.pack-char',
          {},
          h('div.pack-char-head', {}, n, btn('', () => {
            m.characters.splice(i, 1);
            renderChars();
          }, { iconName: 'ri-delete-bin-line', cls: 'ghost small', title: '移除这个角色' })),
          p,
          ng,
        );
      }),
      btn('加一个角色', () => {
        m.characters.push({ name: `角色 ${m.characters.length + 1}`, prompt: '', negative: '', pos: 'C3' });
        renderChars();
      }, { iconName: 'ri-user-add-line', cls: 'ghost small' }),
    );
  }
  function renderParams() {
    paramsBox.replaceChildren(
      h('div.help', {}, m.params ? paramsText(m.params) : '不含参数'),
      h(
        'div.btn-row',
        {},
        btn(m.params ? '换成工作台当前的' : '加入工作台当前的', () => {
          m.params = paramsOf(state.draft);
          renderParams();
        }, { cls: 'ghost small', iconName: 'ri-equalizer-line' }),
        m.params
          ? btn('移除参数', () => {
              m.params = null;
              renderParams();
            }, { cls: 'ghost small', iconName: 'ri-close-line' })
          : null,
      ),
    );
  }
  m.characters ||= [];
  renderChars();
  renderParams();
  sheet({
    title: '编辑组合',
    full: true,
    content: h(
      'div.pack-form',
      {},
      h('div.field', {}, h('label', {}, '名称'), name),
      h('div.field', {}, h('label', {}, '正面提示词'), prompt),
      h('div.field', {}, h('label', {}, '负面提示词'), negative),
      h('div.field', {}, h('label', {}, '角色'), chars),
      h('div.field', {}, h('label', {}, '参数'), paramsBox),
    ),
    actions: [
      { label: '取消', cls: 'ghost' },
      {
        label: '保存',
        cls: 'primary',
        onClick: async () => {
          m.name = name.value.trim() || pack.name;
          m.prompt = prompt.value.trim();
          m.negative = negative.value.trim();
          m.characters = m.characters.filter((c) => c.prompt.trim() || c.negative.trim());
          await store.saveMaterial(m);
          toast('已保存');
        },
      },
    ],
  });
}

/**
 * Puts a snippet or character material into a pack (or a new pack when target is null).
 * Snippets ask whether they belong to the positive or the negative prompt.
 */
export async function addToPack(material, target) {
  let where = 'prompt';
  if (material.kind === 'snippet') {
    where = await choose(`「${material.name}」放进组合的`, [
      { value: 'prompt', label: '正面提示词', icon: 'ri-add-circle-line' },
      { value: 'negative', label: '负面提示词', icon: 'ri-forbid-line' },
    ]);
    if (!where) return null;
  }
  const pack = target
    ? structuredClone(target)
    : { kind: 'pack', name: material.name, prompt: '', negative: '', characters: [], params: null };
  if (material.kind === 'character') {
    pack.characters ||= [];
    pack.characters.push({ name: material.name, prompt: material.text || '', negative: material.negative || '', pos: 'C3' });
  } else {
    pack[where] = mergePrompt(pack[where], material.text || '');
  }
  const saved = await store.saveMaterial(pack);
  toast(target ? `已放进「${pack.name}」` : `已新建组合「${pack.name}」`);
  return saved;
}

/** Choose a pack (or a new one) for a material, without dragging. */
export async function addToPackMenu(material) {
  const packs = state.materials.filter((m) => m.kind === 'pack');
  const v = await choose('放进哪个组合', [
    { value: '__new', label: '新建组合', icon: 'ri-add-line' },
    ...packs.map((p) => ({ value: p.id, label: p.name, hint: packSummary(p), icon: 'ri-inbox-archive-line' })),
  ]);
  if (!v) return null;
  return addToPack(material, v === '__new' ? null : packs.find((p) => p.id === v));
}
