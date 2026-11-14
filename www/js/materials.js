// Materials: reusable prompt snippets, characters and random pools.
import { h, icon, iconBtn, btn, sheet, toast, choose, confirmDialog, segmented, field } from './ui.js';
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
    h('header.topbar', {}, h('div.topbar-title', {}, '素材'), h('div.spacer'), iconBtn('ri-add-line', () => edit(null), { title: '新建' })),
    segWrap,
    h('div.scroll', {}, list, h('div.bottom-space')),
  );
  segWrap.append(
    segmented([['snippet', '片段'], ['character', '角色'], ['pool', '随机池']], tab, (v) => {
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
          icon(tab === 'pool' ? 'ri-dice-line' : tab === 'character' ? 'ri-user-star-line' : 'ri-bookmark-3-line'),
          h('div', {}, { snippet: '还没有片段', character: '还没有角色素材', pool: '还没有随机池' }[tab]),
          h(
            'div.help',
            {},
            {
              snippet: '把常用的画风串、场景、构图存成片段，随时插入提示词。',
              character: '保存角色的外貌和负面，多人图时一键加入。',
              pool: '随机池里放多个候选（画师串、动作、服装…），提示词里写 __池名__，每张图生成前各抽一次。',
            }[tab],
          ),
          btn('新建', () => edit(null), { iconName: 'ri-add-line', cls: 'ghost' }),
        ),
      );
      return;
    }
    list.replaceChildren(
      ...items.map((m) =>
        h(
          'button.mat-row',
          { type: 'button', onclick: () => open(m) },
          h('div.mat-name', {}, tab === 'pool' ? icon('ri-dice-line') : null, m.name),
          h('div.mat-preview', {}, tab === 'pool' ? `${m.entries?.length || 0} 项：${(m.entries || []).slice(0, 6).map((e) => e.text).join(' / ')}` : m.text),
        ),
      ),
    );
  }

  async function open(m) {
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
    options.push({ value: 'edit', label: '编辑', icon: 'ri-edit-line' }, { value: 'delete', label: '删除', icon: 'ri-delete-bin-line' });
    const v = await choose(m.name, options);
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
