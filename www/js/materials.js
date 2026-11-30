// Materials: reusable prompt snippets, characters, packs and random pools.
import { h, icon, iconBtn, btn, sheet, toast, choose, confirmDialog, segmented, field, pushBack } from './ui.js';
import { savePackDialog, applyPackDialog, editPackDialog, addToPack, addToPackMenu, packSummary } from './packs.js';
import * as store from './store.js';
import { state, on, setDraft, emit } from './store.js';
import { randomToken } from './prompt.js';
import { MODELS } from './models.js';

export function materialsView() {
  const el = h('div.view.materials');
  let tab = 'snippet';
  const list = h('div.mat-list');
  const segWrap = h('div.seg-wrap');
  el.append(
    h('header.topbar', {}, h('div.topbar-title', {}, '素材'), h('div.spacer'), iconBtn('ri-add-line', () => (tab === 'pack' ? savePackDialog(state.draft) : edit(null)), { title: '新建' })),
    segWrap,
    h('div.scroll', {}, list, h('div.bottom-space')),
  );
  const dropBar = h('div.drop-bar');
  el.append(dropBar);
  segWrap.append(
    segmented([['snippet', '片段'], ['character', '角色'], ['pack', '组合'], ['pool', '随机池']], tab, (v) => {
      tab = v;
      render();
    }),
  );

  function render() {
    const items = state.materials.filter((m) => m.kind === tab).sort((a, b) => (b.uses || 0) - (a.uses || 0) || b.createdAt - a.createdAt);
    if (!items.length) {
      list.replaceChildren(
        h(
          'div.empty',
          {},
          icon({ pool: 'ri-dice-line', character: 'ri-user-star-line', pack: 'ri-inbox-archive-line' }[tab] || 'ri-bookmark-3-line'),
          h('div', {}, { snippet: '还没有片段', character: '还没有角色素材', pool: '还没有随机池', pack: '还没有组合' }[tab]),
          h(
            'div.help',
            {},
            {
              snippet: '把常用的画风串、场景、构图存成片段，随时插入提示词。',
              character: '保存角色的外貌和负面，多人图时一键加入。',
              pool: '随机池里放多个候选（画师串、动作、服装…），提示词里写 __池名__，每张图生成前各抽一次。',
              pack: '组合把正面、负面、角色（还可以加参数）存在一起，一键用回工作台。在工作台右上角点「打包」，或者在片段和角色里长按一项拖进来。',
            }[tab],
          ),
          tab === 'pack'
            ? btn('打包工作台当前的提示词', () => savePackDialog(state.draft), { iconName: 'ri-inbox-archive-line', cls: 'ghost' })
            : btn('新建', () => edit(null), { iconName: 'ri-add-line', cls: 'ghost' }),
        ),
      );
      return;
    }
    const rows = items.map((m) => {
      const row = h(
        'button.mat-row',
        { type: 'button', 'data-id': m.id },
        h(
          'div.mat-name',
          {},
          tab === 'pool' ? icon('ri-dice-line') : tab === 'pack' ? icon('ri-inbox-archive-line') : null,
          m.name,
          tab === 'pack' ? h('span.mat-badge', {}, packSummary(m)) : null,
        ),
        h(
          'div.mat-preview',
          {},
          tab === 'pool'
            ? `${m.entries?.length || 0} 项：${(m.entries || []).slice(0, 6).map((e) => e.text).join(' / ')}`
            : tab === 'pack'
              ? [m.prompt, ...(m.characters || []).map((c) => `${c.name}：${c.prompt}`)].filter(Boolean).join('　|　') || m.negative || ''
              : m.text,
        ),
      );
      if (m.kind === 'snippet' || m.kind === 'character') draggable(row, m);
      else row.addEventListener('click', () => open(m));
      return row;
    });
    const hint =
      (tab === 'snippet' || tab === 'character') && rows.length
        ? h('div.lib-status', {}, icon('ri-drag-move-2-line'), ' 长按一项可以拖进组合')
        : null;
    list.replaceChildren(...[hint, ...rows].filter(Boolean));
  }

  // ---------- long press, then drag onto a pack ----------
  function draggable(row, m) {
    let timer = null;
    let start = null;
    let drag = null;
    let suppressClick = false;
    const HOLD = 420;
    const cancelHold = () => {
      clearTimeout(timer);
      timer = null;
    };
    row.addEventListener('contextmenu', (e) => e.preventDefault());
    row.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      start = { x: e.clientX, y: e.clientY, id: e.pointerId, type: e.pointerType };
      suppressClick = false;
      timer = setTimeout(() => {
        timer = null;
        if (start) begin(start.id, start.x, start.y, start.type);
      }, HOLD);
    });
    row.addEventListener('pointermove', (e) => {
      if (!start || e.pointerId !== start.id) return;
      if (timer && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancelHold(); // it is a scroll
      if (drag) move(e.clientX, e.clientY);
    });
    const finish = async (e, dropped) => {
      if (!start || e.pointerId !== start.id) return;
      cancelHold();
      start = null;
      if (!drag) return;
      const target = dropped ? targetAt(e.clientX, e.clientY) : null;
      end();
      suppressClick = true;
      if (target) {
        const pack = target === '__new' ? null : state.materials.find((x) => x.id === target);
        await addToPack(m, pack);
      }
    };
    row.addEventListener('pointerup', (e) => finish(e, true));
    row.addEventListener('pointercancel', (e) => finish(e, false));
    // once dragging, the page must not scroll under the finger
    row.addEventListener('touchmove', (e) => {
      if (drag) e.preventDefault();
    }, { passive: false });
    row.addEventListener('click', (e) => {
      if (suppressClick) {
        suppressClick = false;
        e.preventDefault();
        return;
      }
      open(m);
    });

    function begin(pointerId, x, y, type) {
      if (type === 'mouse')
        try {
          row.setPointerCapture(pointerId);
        } catch {}
      navigator.vibrate?.(15);
      row.classList.add('dragging');
      const ghost = h('div.drag-ghost', {}, icon(m.kind === 'character' ? 'ri-user-star-line' : 'ri-bookmark-3-line'), h('span', {}, m.name));
      document.body.append(ghost);
      drag = { ghost, over: null, release: pushBack(() => end()) };
      showTargets();
      move(x, y);
    }
    function move(x, y) {
      drag.ghost.style.transform = `translate(${Math.max(4, x - 40)}px, ${y - 72}px)`;
      const t = targetAt(x, y);
      for (const el of dropBar.querySelectorAll('[data-drop]')) el.classList.toggle('over', el.dataset.drop === t);
    }
    function end() {
      if (!drag) return;
      drag.ghost.remove();
      drag.release();
      drag = null;
      row.classList.remove('dragging');
      dropBar.classList.remove('show');
    }
  }

  function targetAt(x, y) {
    const hit = document.elementFromPoint(x, y)?.closest?.('[data-drop]');
    return hit && dropBar.contains(hit) ? hit.dataset.drop : null;
  }

  function showTargets() {
    const packs = state.materials.filter((x) => x.kind === 'pack').sort((a, b) => b.createdAt - a.createdAt);
    dropBar.replaceChildren(
      h('div.drop-title', {}, '拖到组合上松手'),
      h(
        'div.drop-targets',
        {},
        ...packs.map((p) => h('div.drop-target', { 'data-drop': p.id }, icon('ri-inbox-archive-line'), h('span', {}, p.name))),
        h('div.drop-target.new', { 'data-drop': '__new' }, icon('ri-add-line'), h('span', {}, '新建组合')),
      ),
    );
    dropBar.classList.add('show');
  }

  async function open(m) {
    if (m.kind === 'pack') return openPack(m);
    const d = state.draft;
    const options =
      m.kind === 'pool'
        ? [
            { value: 'insert', label: `插入 __${m.name}__ 到提示词`, icon: 'ri-add-circle-line' },
            { value: 'insert2', label: `插入 __${m.name}*2__（抽两项）`, icon: 'ri-add-circle-line' },
            ...d.characters.map((c, i) => ({ value: 'char:' + i, label: `插入到${c.name || '角色 ' + (i + 1)}`, icon: 'ri-user-line' })),
          ]
        : m.kind === 'character'
          ? [{ value: 'addchar', label: '作为新角色加入', icon: 'ri-user-add-line', disabled: d.characters.length >= MODELS[d.model].maxCharacters }]
          : [
              { value: 'prompt', label: '插入提示词', icon: 'ri-add-circle-line' },
              { value: 'negative', label: '插入负面提示词', icon: 'ri-forbid-line' },
              ...d.characters.map((c, i) => ({ value: 'char:' + i, label: `插入到${c.name || '角色 ' + (i + 1)}`, icon: 'ri-user-line' })),
            ];
    if (m.kind !== 'pool') options.push({ value: 'pack', label: '放进组合…', icon: 'ri-inbox-archive-line' });
    options.push({ value: 'edit', label: '编辑', icon: 'ri-edit-line' }, { value: 'delete', label: '删除', icon: 'ri-delete-bin-line' });
    const v = await choose(m.name, options);
    if (v === 'pack') return addToPackMenu(m);
    const join = (a, b) => [String(a || '').trim().replace(/[,，]\s*$/, ''), b].filter(Boolean).join(', ');
    const text = m.kind === 'pool' ? randomToken({ pool: m.name, count: v === 'insert2' ? 2 : 1 }) : m.text;
    if (v === 'insert' || v === 'insert2' || v === 'prompt') {
      setDraft({ prompt: join(d.prompt, text) });
      used(m, '已插入提示词');
    } else if (v === 'negative') {
      setDraft({ negative: join(d.negative, text) });
      used(m, '已插入负面提示词');
    } else if (v?.startsWith('char:')) {
      const c = d.characters[Number(v.slice(5))];
      c.prompt = join(c.prompt, text);
      setDraft({});
      used(m, `已插入${c.name}`);
    } else if (v === 'addchar') {
      const cells = ['B3', 'D3', 'C3', 'A3', 'E3', 'C2'];
      d.characters.push({ id: 'c' + Date.now().toString(36), name: m.name, prompt: m.text, negative: m.negative || '', pos: cells[d.characters.length % 6], enabled: true });
      setDraft({});
      used(m, '已加入角色');
    } else if (v === 'edit') edit(m);
    else if (v === 'delete') {
      if (await confirmDialog(`删除「${m.name}」？`, { danger: true, ok: '删除' })) await store.deleteMaterial(m.id);
    }
  }

  async function openPack(m) {
    const v = await choose(m.name, [
      { value: 'apply', label: '用到工作台…', hint: packSummary(m), icon: 'ri-check-double-line' },
      { value: 'edit', label: '编辑', icon: 'ri-edit-line' },
      { value: 'delete', label: '删除', icon: 'ri-delete-bin-line' },
    ]);
    if (v === 'apply') applyPackDialog(m);
    else if (v === 'edit') editPackDialog(m);
    else if (v === 'delete') {
      if (await confirmDialog(`删除组合「${m.name}」？里面的片段和角色素材不受影响。`, { danger: true, ok: '删除' })) await store.deleteMaterial(m.id);
    }
  }

  function used(m, msg) {
    m.uses = (m.uses || 0) + 1;
    store.saveMaterial(m);
    toast(msg);
    emit('navigate', 'workbench');
  }

  function edit(m) {
    const kind = m?.kind || tab;
    const name = h('input.input', { type: 'text', value: m?.name || '', placeholder: kind === 'pool' ? '池名（不能有 _ * ~）' : '名称' });
    const text = h('textarea.input', {
      rows: kind === 'pool' ? 10 : 5,
      value: kind === 'pool' ? (m?.entries || []).map((e) => (e.chance && e.chance !== 1 ? `${e.text} | ${e.chance}` : e.text)).join('\n') : m?.text || '',
      placeholder: kind === 'pool' ? '一行一项，例如：\nartist:abc, artist:def\nsitting | 2\nstanding' : '提示词',
    });
    const neg = kind === 'character' ? h('textarea.input', { rows: 3, value: m?.negative || '', placeholder: '角色负面（可空）' }) : null;
    if (!m && kind !== 'pool') {
      text.value = kind === 'character' ? '' : state.draft.prompt;
    }
    sheet({
      title: m ? '编辑素材' : { snippet: '新建片段', character: '新建角色', pool: '新建随机池' }[kind],
      content: h(
        'div',
        {},
        field('名称', name),
        h('div.field', {}, h('label', {}, kind === 'pool' ? '候选（每行一项，「| 数字」设相对概率）' : '提示词'), text),
        neg ? h('div.field', {}, h('label', {}, '负面'), neg) : null,
        kind === 'pool' ? h('p.help', {}, '写法：__池名__ 抽一项；__池名*2__ 抽两项不重复；__池名*2r__ 可重复；__池名~0.8-1.2__ 每项权重随机。') : null,
      ),
      actions: [
        { label: '取消', cls: 'ghost' },
        {
          label: '保存',
          cls: 'primary',
          onClick: async () => {
            const n = name.value.trim();
            if (!n) {
              toast('请填写名称');
              return false;
            }
            if (kind === 'pool' && /[_*~\n]/.test(n)) {
              toast('池名不能有 _ * ~');
              return false;
            }
            if (kind === 'pool' && state.materials.some((x) => x.kind === 'pool' && x.name === n && x.id !== m?.id)) {
              toast('已有同名随机池');
              return false;
            }
            const record = m ? { ...m } : { kind };
            record.name = n;
            if (kind === 'pool') {
              record.entries = text.value
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean)
                .map((l, i) => {
                  const mm = /^(.*?)\s*\|\s*(\d*\.?\d+)\s*$/.exec(l);
                  return { id: 'e' + i, text: mm ? mm[1] : l, chance: mm ? Number(mm[2]) : 1 };
                });
              if (m && m.name !== n) renamePool(m.name, n);
            } else {
              record.text = text.value.trim();
              if (neg) record.negative = neg.value.trim();
            }
            await store.saveMaterial(record);
            toast('已保存');
          },
        },
      ],
    });
  }

  function renamePool(from, to) {
    const re = new RegExp(`__${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[*~_])`, 'g');
    const d = state.draft;
    d.prompt = d.prompt.replace(re, `__${to}`);
    for (const c of d.characters) c.prompt = c.prompt.replace(re, `__${to}`);
    setDraft({});
  }

  on('materials', render);
  render();
  return { el, onShow: render };
}
