// Offline Chinese tag dictionary (DanbooruSearchOnline data, GPL-3.0) plus the user's own edits.
import * as db from './db.js';
import { normTag } from './prompt.js';

export const CATEGORIES = [
  ['Unsorted', '未分类'],
  ['ArtistEra', '画师年代'],
  ['Subject', '角色组成'],
  ['Identity', '身份物种'],
  ['Body', '外貌身体'],
  ['Clothing', '服装配饰'],
  ['Action', '动作表情'],
  ['Environment', '环境背景'],
  ['Composition', '镜头光影'],
  ['StyleQuality', '风格质量'],
];

let tags = [];
let cns = [];
let cats = [];
let index = new Map();
let user = new Map();
let ready = null;

export function load() {
  if (ready) return ready;
  ready = (async () => {
    const text = await (await fetch('data/dict.tsv')).text();
    let total = 0;
    for (let p = 0; p < text.length; ) {
      const nl = text.indexOf('\n', p);
      const end = nl < 0 ? text.length : nl;
      if (end > p && !(end === p + 1 && text.charCodeAt(p) === 13)) total++;
      if (nl < 0) break;
      p = nl + 1;
    }
    tags = new Array(total);
    cns = new Array(total);
    cats = new Uint8Array(total);
    let i = 0;
    for (let p = 0; p < text.length; ) {
      const nl = text.indexOf('\n', p);
      let end = nl < 0 ? text.length : nl;
      if (end > p && text.charCodeAt(end - 1) === 13) end--;
      if (end > p) {
        const a = text.indexOf('\t', p);
        const b = a >= 0 && a < end ? text.indexOf('\t', a + 1) : -1;
        const tag = a >= 0 && a < end ? text.slice(p, a) : text.slice(p, end);
        let rawCn = '';
        let cat = 0;
        if (a >= 0 && a < end) {
          if (b >= 0 && b < end) {
            rawCn = text.slice(a + 1, b);
            cat = Number(text.slice(b + 1, end)) || 0;
          } else {
            rawCn = text.slice(a + 1, end);
          }
        }
        const cn = rawCn === '=' ? tag : rawCn === '~' ? tag.replace(/_/g, ' ') : rawCn;
        tags[i] = tag;
        cns[i] = cn;
        cats[i] = cat;
        index.set(tag, i);
        i++;
      }
      if (nl < 0) break;
      p = nl + 1;
    }
    for (const row of await db.all('dict')) user.set(row.tag, row);
    await loadPhrases();
  })();
  return ready;
}

export function isReady() {
  return index.size > 0;
}

export function lookup(tag) {
  const t = normTag(tag);
  const u = user.get(t);
  if (u) return { tag: t, cn: u.cn, cat: u.cat ?? 0, user: true };
  const i = index.get(t);
  if (i === undefined) return null;
  return { tag: t, cn: cns[i], cat: cats[i] };
}

export function translate(tag) {
  return lookup(tag)?.cn || '';
}

const hasCjk = (s) => /[㐀-鿿]/.test(s);

/** Search by English prefix/contains or Chinese contains. */
export function search(query, { limit = 50, cat = -1 } = {}) {
  const q = String(query || '').trim();
  const results = [];
  const seen = new Set();
  const push = (tag, cn, c, user = false) => {
    if (seen.has(tag) || results.length >= limit) return;
    if (cat >= 0 && c !== cat) return;
    seen.add(tag);
    results.push({ tag, cn, cat: c, user });
  };
  for (const [tag, u] of user) {
    if (!q || tag.includes(normTag(q)) || (u.cn || '').includes(q)) push(tag, u.cn, u.cat ?? 0, true);
  }
  if (!q) {
    for (let i = 0; i < tags.length && results.length < limit; i++) push(tags[i], cns[i], cats[i]);
    return results;
  }
  if (hasCjk(q)) {
    if (cat < 0) {
      const hits = [];
      for (const [k, v] of phrases) if (k === q) hits.unshift([k, v]); else if (k.startsWith(q) && hits.length < 6) hits.push([k, v]);
      for (const [k, v] of hits.slice(0, 3)) {
        if (seen.has(v) || results.length >= limit) continue;
        seen.add(v);
        results.push({ tag: v, cn: k, cat: -1, phrase: true });
      }
    }
    // plain tags first; names of characters and series (they carry a qualifier in brackets) after
    const tiers = [(i) => cns[i] === q, (i) => cns[i].startsWith(q), (i) => cns[i].includes(q)];
    for (const hit of tiers)
      for (const named of [false, true])
        for (let i = 0; i < tags.length && results.length < limit; i++)
          if (hit(i) && tags[i].includes('(') === named) push(tags[i], cns[i], cats[i]);
    return results;
  }
  const n = normTag(q);
  const exact = index.get(n);
  if (exact !== undefined) push(tags[exact], cns[exact], cats[exact]);
  for (let i = 0; i < tags.length && results.length < limit; i++) if (tags[i].startsWith(n)) push(tags[i], cns[i], cats[i]);
  for (let i = 0; i < tags.length && results.length < limit; i++) if (tags[i].includes(n)) push(tags[i], cns[i], cats[i]);
  return results;
}

/** Tags whose translation contains the Chinese query (for library search). */
export function tagsForChinese(q, limit = 300) {
  const out = [];
  for (const [tag, u] of user) if ((u.cn || '').includes(q)) out.push(tag);
  for (let i = 0; i < tags.length && out.length < limit; i++) if (cns[i].includes(q)) out.push(tags[i]);
  return out;
}

export async function setUser(tag, cn, cat = 0) {
  const t = normTag(tag);
  if (!t) return;
  const row = { tag: t, cn: String(cn || '').trim(), cat };
  user.set(t, row);
  await db.put('dict', row);
}

export async function removeUser(tag) {
  const t = normTag(tag);
  user.delete(t);
  await db.del('dict', t);
}

export function userEntries() {
  return [...user.values()];
}

export function count() {
  return tags.length;
}

// ---------- Chinese phrases → tags (offline) ----------
const phrases = new Map(); // 中文说法 → "tag one, tag two"
let cnIndex = null; // 译文 → tag，取词典里最先出现的
let maxKey = 1;

const COLORS = {
  黑: 'black', 白: 'white', 红: 'red', 蓝: 'blue', 绿: 'green', 紫: 'purple', 粉: 'pink', 粉红: 'pink', 橙: 'orange', 橘: 'orange',
  棕: 'brown', 褐: 'brown', 茶: 'brown', 灰: 'grey', 银: 'grey', 金: 'blonde', 黄: 'blonde', 青: 'aqua', 浅蓝: 'light blue', 淡蓝: 'light blue',
  深蓝: 'dark blue', 浅绿: 'light green', 深绿: 'dark green', 浅紫: 'light purple', 浅棕: 'light brown', 白金: 'platinum blonde',
};
const EYE_COLOR = { blonde: 'yellow', 'light blue': 'blue', 'dark blue': 'blue', 'light green': 'green', 'dark green': 'green', 'light purple': 'purple', 'light brown': 'brown', 'platinum blonde': 'yellow' };
const CLOTH_COLOR = { blonde: 'yellow', 'light blue': 'blue', 'dark blue': 'blue', 'light green': 'green', 'dark green': 'green', 'light purple': 'purple', 'light brown': 'brown', 'platinum blonde': 'white', aqua: 'aqua' };

async function loadPhrases() {
  try {
    const text = await (await fetch('data/phrases.tsv')).text();
    for (const line of text.split('\n')) {
      if (!line || line[0] === '#') continue;
      const [keys, value] = line.split('\t');
      if (!value) continue;
      for (const k of keys.split('|')) if (k) phrases.set(k, value.trim());
    }
  } catch {}
  for (const [cn, en] of Object.entries(COLORS)) {
    for (const k of [`${cn}发`, `${cn}头发`, `${cn}色头发`, `${cn}色的头发`, `${cn}毛`]) if (!phrases.has(k)) phrases.set(k, `${en} hair`);
    const eye = `${EYE_COLOR[en] || en} eyes`;
    for (const k of [`${cn}眼`, `${cn}瞳`, `${cn}眼睛`, `${cn}色眼睛`, `${cn}色的眼睛`, `${cn}色瞳孔`, `${cn}眸`]) if (!phrases.has(k)) phrases.set(k, eye);
  }
  phrases.set('银发', 'grey hair');
  phrases.set('白发', 'white hair');
  for (const k of phrases.keys()) if (k.length > maxKey) maxKey = k.length;
  maxKey = Math.min(12, maxKey);
}

function buildCnIndex() {
  cnIndex = new Map();
  for (let i = 0; i < tags.length; i++) {
    const cn = cns[i];
    if (!cn || cn.length < 2 || cn.length > 12 || !hasCjk(cn)) continue;
    if (!cnIndex.has(cn)) cnIndex.set(cn, tags[i]);
    // 「纳西妲（原神）」也能用「纳西妲」查到
    const cut = cn.search(/[（(]/);
    if (cut >= 2 && !cnIndex.has(cn.slice(0, cut))) cnIndex.set(cn.slice(0, cut), tags[i]);
  }
  for (const [tag, u] of user) if (u.cn && u.cn.length >= 2) cnIndex.set(u.cn, tag);
}

const STOP = /^(?:的|了|着|在|一个|一位|一名|一只|有|和|与|跟|她|他|它|是|地|被|把|正在|正|很|非常|穿着|穿|戴着|戴|身穿|身着|里|中|上|下|旁|边|时|那|这|个|位|名|只|条|件|双|带着|带|还|并|且|而|向|对|从|让|用|以|及|或|等|前|后|天|处|呢|吧|啊|哦|嗯|画面|背景是|背景|场景|画风|风格|感觉|氛围|想要|我想|希望|一张|一幅|图|图片)+/;
const PUNCT = /[\s,，。.!！?？、;；:：()（）「」『』“”"'‘’~～…—\-\/\\|]/;
const COLOR_AT = new RegExp(`^(${Object.keys(COLORS).sort((a, b) => b.length - a.length).join('|')})(?:色)?(?:的)?`);

// `loose` is true right after characters that matched nothing: short matches there are usually
// the tail of an unknown word (量子纠缠, 躲猫猫), so only longer ones count.
function matchAt(text, i, loose = false) {
  for (let len = Math.min(maxKey, text.length - i); len >= 1; len--) {
    const w = text.slice(i, i + len);
    const p = phrases.get(w);
    if (p && !(loose && len < 2)) return { len, tags: p.split(',').map((t) => t.trim()), src: w };
    if (len >= (loose ? 3 : 2)) {
      const t = cnIndex.get(w);
      if (t) return { len, tags: [t.replace(/_/g, ' ')], src: w };
    }
  }
  return null;
}

/**
 * Splits a Chinese description into tags without any network.
 * Returns { items: [{ src, tags }], unknown: [fragments that were not recognised] }.
 */
export function segment(input) {
  if (!cnIndex) buildCnIndex();
  const text = String(input || '');
  const items = [];
  const unknown = [];
  const seen = new Set();
  let buf = '';
  const strip = (value) => {
    let rest = value;
    for (let guard = 0; guard < 8; guard++) {
      const m = STOP.exec(rest);
      if (!m) break;
      rest = rest.slice(m[0].length);
    }
    return rest.replace(/(?:的|了|着|里|中|上|下|地)+$/, '');
  };
  const flush = () => {
    const rest = strip(buf);
    buf = '';
    if (rest && hasCjk(rest)) unknown.push(rest);
    else if (rest && /[a-z]/i.test(rest)) add({ src: rest, tags: [rest.trim().toLowerCase()] });
  };
  const add = (item) => {
    const fresh = item.tags.filter((t) => t && !seen.has(t));
    fresh.forEach((t) => seen.add(t));
    if (fresh.length) items.push({ src: item.src, tags: fresh });
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (PUNCT.test(ch)) {
      flush();
      i++;
      continue;
    }
    if (/[a-z0-9]/i.test(ch) && !/^(?:jk|JK|q版|Q版|t恤|T恤|lo裙)/.test(text.slice(i))) {
      // keep English the user typed (already a tag or a name)
      const m = /^[a-z0-9][a-z0-9 _:'()&.\-]*/i.exec(text.slice(i));
      flush();
      add({ src: m[0], tags: [m[0].trim().toLowerCase().replace(/_/g, ' ')] });
      i += m[0].length;
      continue;
    }
    // 颜色 + 物件：白色的连衣裙 → white dress（词典里有才合并）
    const color = COLOR_AT.exec(text.slice(i));
    if (color && !phrases.has(text.slice(i, i + color[0].length + 1))) {
      const next = matchAt(text, i + color[0].length);
      if (next && next.tags.length === 1) {
        const en = COLORS[color[1]];
        const combined = `${CLOTH_COLOR[en] || en} ${next.tags[0]}`;
        if (index.has(normTag(combined))) {
          flush();
          add({ src: text.slice(i, i + color[0].length + next.len), tags: [combined] });
          i += color[0].length + next.len;
          continue;
        }
      }
    }
    const hit = matchAt(text, i, strip(buf) !== '');
    if (hit) {
      flush();
      add(hit);
      i += hit.len;
    } else {
      buf += ch;
      i++;
    }
  }
  flush();
  return { items, unknown };
}

/** Dictionary tags close to an unknown tag (shared words), best first. */
export function candidates(tag, limit = 8) {
  const words = normTag(tag).split(/[_\-]+/).filter((w) => w.length > 1 || /\d/.test(w));
  if (!words.length) return [];
  const matchers = words.map((w) => [w, new RegExp(`(^|_)${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(_|$)`)]);
  const scored = [];
  for (let i = 0; i < tags.length; i++) {
    const t = tags[i];
    let score = 0;
    for (const [w, re] of matchers) {
      if (!t.includes(w)) continue;
      score += re.test(t) ? 2 : 1;
    }
    if (!score) continue;
    if (t.includes('(')) score -= 1.5; // names of characters and series are rarely what was meant
    const extra = t.split('_').length - words.length;
    scored.push([score - Math.max(0, extra) * 0.4 - i / 1e6, i]);
  }
  scored.sort((a, b) => b[0] - a[0]);
  const out = [];
  const used = new Set();
  // each word that is a tag by itself comes first, so a made-up compound can be split into real tags
  for (const w of words) {
    const i = index.get(w);
    if (i !== undefined && !used.has(i)) {
      used.add(i);
      out.push({ tag: tags[i], cn: cns[i] });
    }
  }
  for (const [, i] of scored) {
    if (out.length >= limit + words.length) break;
    if (used.has(i)) continue;
    used.add(i);
    out.push({ tag: tags[i], cn: cns[i] });
  }
  return out;
}

export function hasTag(tag) {
  const t = normTag(tag);
  return index.has(t) || user.has(t);
}

/** True for tags listed in the built-in phrase table (trusted even when the dictionary lacks them). */
let phraseTags = null;
export function isPhraseTag(tag) {
  if (!phraseTags) {
    phraseTags = new Set();
    for (const v of phrases.values()) for (const t of v.split(',')) phraseTags.add(normTag(t));
  }
  return phraseTags.has(normTag(tag));
}

export function releaseCaches() {
  cnIndex = null;
  phraseTags = null;
}
