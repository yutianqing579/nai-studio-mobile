// V5 control tags: special tags NovelAI V5 understands (complexity, transparency, era, visual-novel assets).
// They stay ordinary tags in the prompt; the editor only recognises them, names them in Chinese and offers
// a picker. List and wording follow NovelAI Prompt Studio's src/lib/v5Controls.ts (GPL-3.0).

export const CONTROL_GROUPS = [
  {
    id: 'complexity',
    label: '复杂度',
    exclusive: true,
    items: [
      { tag: 'low complexity', short: '低', help: '画面简单，可能明显改变画风' },
      { tag: 'medium complexity', short: '中', help: '中等复杂度；和 Effort 的 Medium 无关' },
      { tag: 'high complexity', short: '高', help: '精细插画的常用起点，通常放在提示词末尾' },
      { tag: 'ultra complexity', short: '极高', help: '极高复杂度，会改变画风，不等于更清晰' },
    ],
  },
  {
    id: 'alpha',
    label: '透明',
    exclusive: false,
    items: [
      { tag: 'transparent background', short: '透明背景', help: '直接生成透明背景的图片' },
      { tag: 'has alpha', short: '透明通道', help: '画面带透明通道，常接在光效、粒子之后' },
      { tag: 'alpha transparency', short: '半透明', help: '让物体或特效本身呈半透明' },
    ],
  },
  {
    id: 'era',
    label: '年代感',
    exclusive: true,
    items: [
      { tag: 'meta:novel era', short: '偏旧', help: '画风略偏旧；实际效果可能不明显' },
      { tag: 'meta:golden era', short: '偏新', help: '画风稍偏现代；实际效果可能不明显' },
    ],
  },
  {
    id: 'vn',
    label: '视觉小说',
    exclusive: false,
    items: [
      { tag: 'visual novel art', short: '整体风格', help: '视觉小说的整体画风' },
      { tag: 'visual novel bg', short: '背景', help: '视觉小说背景素材' },
      { tag: 'visual novel cg', short: '剧情 CG', help: '视觉小说的剧情事件图' },
      { tag: 'visual novel sprite', short: '立绘', help: '角色立绘素材，可搭配透明背景' },
      { tag: 'visual novel chibi', short: 'Q 版', help: 'Q 版角色素材，可搭配透明背景' },
    ],
  },
  {
    id: 'other',
    label: '其他',
    exclusive: false,
    items: [
      { tag: 'depthness', short: '明暗层次', help: '加强明暗塑造的深度' },
      { tag: 'attractive male', short: '男性魅力', help: '让男性角色外貌更有吸引力' },
    ],
  },
];

// matching ignores case, treats "_" as a space and "meta: x" as "meta:x"
export const normControl = (s) =>
  String(s || '')
    .trim()
    .toLowerCase()
    .replaceAll('_', ' ')
    .replace(/\s+/g, ' ')
    .replace(/^meta\s*:\s*/, 'meta:');

const INDEX = new Map(CONTROL_GROUPS.flatMap((group) => group.items.map((item) => [normControl(item.tag), { group, item }])));
const nameOf = (group, item) => (group.id === 'alpha' || group.id === 'other' ? item.short : `${group.label}·${item.short}`);

export const isV5 = (model) => !!model && model.startsWith('nai-diffusion-5');

/** { group, item, name, nonstandard } when the tag is a V5 control tag, else null. */
export function matchControl(tag) {
  if (!tag) return null;
  const hit = INDEX.get(normControl(tag));
  if (!hit) return null;
  return { ...hit, name: nameOf(hit.group, hit.item), nonstandard: String(tag).trim() !== hit.item.tag };
}

/** Indexes of tags that clash inside one exclusive group (two different complexity levels, say). */
export function controlConflicts(texts) {
  const byGroup = new Map();
  texts.forEach((t, i) => {
    const m = matchControl(t);
    if (m?.group.exclusive) byGroup.set(m.group, [...(byGroup.get(m.group) || []), { i, key: normControl(t) }]);
  });
  const out = new Map();
  for (const [group, list] of byGroup) {
    if (new Set(list.map((x) => x.key)).size < 2) continue; // the same level written twice is a duplicate, not a clash
    for (const x of list) out.set(x.i, group);
  }
  return out;
}

/** Autocomplete: control tags matching what was typed (Chinese name, group or English). */
export function suggestControls(query, limit = 4) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const out = [];
  for (const group of CONTROL_GROUPS)
    for (const item of group.items) {
      const name = nameOf(group, item);
      const hay = [item.tag, name, group.label, item.short].join(' ').toLowerCase();
      if (hay.includes(q) || (q.length > 1 && normControl(item.tag).startsWith(normControl(q)))) out.push({ tag: item.tag, cn: name, v5: true });
    }
  return out.slice(0, limit);
}
