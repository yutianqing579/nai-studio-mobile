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
    const lines = text.split('\n');
    tags = new Array(lines.length);
    cns = new Array(lines.length);
    cats = new Uint8Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      const a = lines[i].indexOf('\t');
      const b = lines[i].lastIndexOf('\t');
      tags[i] = lines[i].slice(0, a);
      cns[i] = lines[i].slice(a + 1, b);
      cats[i] = Number(lines[i].slice(b + 1)) || 0;
      index.set(tags[i], i);
    }
    for (const row of await db.all('dict')) user.set(row.tag, row);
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
    for (let i = 0; i < tags.length && results.length < limit; i++) if (cns[i] === q) push(tags[i], cns[i], cats[i]);
    for (let i = 0; i < tags.length && results.length < limit; i++) if (cns[i].startsWith(q)) push(tags[i], cns[i], cats[i]);
    for (let i = 0; i < tags.length && results.length < limit; i++) if (cns[i].includes(q)) push(tags[i], cns[i], cats[i]);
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
