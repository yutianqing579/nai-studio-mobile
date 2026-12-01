// Looking tags up on Danbooru (no account needed): what kind of tag it is, how many pictures use it,
// its other names, and search by English or Chinese / Japanese names. Only tag names are sent.
// Batch lookup follows NovelAI Prompt Studio's electron/danbooru.js (GPL-3.0).
import { request } from './native.js';
import * as db from './db.js';
import { state, emit } from './store.js';

const BASE = 'https://danbooru.donmai.us';
const UA = 'NAIStudioMobile/1.7 (Danbooru tag lookup; +https://github.com/yutianqing579/nai-studio-mobile)';
const BATCH = 50;
const TIMEOUT = 12000;

export const DB_CATEGORY = { 0: '普通', 1: '画师', 3: '作品', 4: '角色', 5: '元数据' };
/** Danbooru category → this app's dictionary category (for colours). */
export const TO_DICT_CAT = { 1: 1, 3: 3, 4: 3 };

export const enabled = () => state.settings.danbooru !== false;

/** The name Danbooru stores: lower case, underscores, "artist:" dropped. */
export function lookupName(v) {
  return String(v || '')
    .trim()
    .replace(/^\s*(?:artist|art)\s*:\s*/i, '')
    .replace(/^[{[(]+|[}\])]+$/g, '')
    .replace(/\s+/g, '_')
    .replace(/([^_(])\(/g, '$1_(')
    .replace(/_+/g, '_')
    .toLowerCase();
}

// ---------- cache ----------
let cache = null;
async function loadCache() {
  if (!cache) cache = new Map(Object.entries((await db.kvGet('danbooru', {})) || {}));
  return cache;
}
let saveTimer;
function saveCache() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // keep the cache from growing without end
    const entries = [...cache.entries()].sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, 5000);
    db.kvSet('danbooru', Object.fromEntries(entries));
  }, 400);
}
/** What is known about a tag: { category, count, deprecated, missing } or null when not looked up yet. */
export function cached(tag) {
  return cache?.get(lookupName(tag)) || null;
}
export async function ready() {
  await loadCache();
}

// ---------- requests ----------
let last = 0;
async function getJson(path) {
  // stay well below Danbooru's limit (10 requests a second for everyone)
  const wait = Math.max(0, last + 350 - Date.now());
  last = Date.now() + wait;
  if (wait) await new Promise((r) => setTimeout(r, wait));
  let res;
  try {
    res = await request({ url: BASE + path, headers: { Accept: 'application/json', 'User-Agent': UA }, timeout: TIMEOUT });
  } catch (e) {
    throw new Error('连不上 Danbooru（可能需要换个网络）');
  }
  if (res.status === 429) throw new Error('Danbooru 说请求太频繁，等一会儿再试');
  if (res.status < 200 || res.status >= 300) throw new Error(`Danbooru 查询失败（HTTP ${res.status}）`);
  try {
    return JSON.parse(new TextDecoder().decode(res.body));
  } catch {
    throw new Error('Danbooru 返回的内容看不懂（可能被网络拦截了）');
  }
}

/** Looks up tags (any spelling); fills the cache. Returns Map(name → info). */
export async function lookupTags(tags) {
  await loadCache();
  const names = [...new Set(tags.map(lookupName).filter((n) => n && n.length <= 170 && !/__|::/.test(n)))];
  const out = new Map();
  for (let i = 0; i < names.length; i += BATCH) {
    const batch = names.slice(i, i + BATCH);
    const q = new URLSearchParams();
    q.set('limit', String(batch.length));
    for (const n of batch) q.append('search[name][]', n);
    q.set('only', 'name,category,post_count,is_deprecated');
    const list = await getJson('/tags.json?' + q.toString());
    const found = new Map((Array.isArray(list) ? list : []).map((t) => [lookupName(t.name), t]));
    for (const n of batch) {
      const t = found.get(n);
      const info = t
        ? { category: Number(t.category), count: Number(t.post_count || 0), deprecated: !!t.is_deprecated, missing: false, at: Date.now() }
        : { category: null, count: 0, deprecated: false, missing: true, at: Date.now() };
      cache.set(n, info);
      out.set(n, info);
    }
  }
  saveCache();
  emit('danbooru');
  return out;
}

/**
 * Search like Danbooru's own search box. English finds tags by words; Chinese or Japanese is matched
 * against the names in Danbooru's wiki and artist pages. Returns [{ tag, label, category, count, matched }].
 */
export async function search(query, limit = 12) {
  const q = String(query || '').trim();
  if (!q) return [];
  const ascii = /^[\x00-\x7f]*$/.test(q);
  const params = new URLSearchParams({ 'search[query]': ascii ? q.replace(/\s+/g, '_').toLowerCase() : q, 'search[type]': 'tag_query', limit: String(limit) });
  const list = await getJson('/autocomplete.json?' + params.toString());
  await loadCache();
  const out = [];
  for (const r of Array.isArray(list) ? list : []) {
    if (!r?.value || String(r.type || '').startsWith('metatag')) continue;
    const info = { category: Number(r.category ?? 0), count: Number(r.post_count || 0), deprecated: false, missing: false, at: Date.now() };
    cache.set(lookupName(r.value), info);
    out.push({ tag: r.value.replace(/_/g, ' '), label: r.label || r.value, category: info.category, count: info.count, matched: r.antecedent || '' });
  }
  saveCache();
  return out;
}

/** The other names (Japanese, Chinese…) Danbooru's wiki lists for a tag. */
export async function otherNames(tag) {
  const name = lookupName(tag);
  const list = await getJson('/wiki_pages.json?' + new URLSearchParams({ 'search[title]': name, limit: '1', only: 'title,other_names' }).toString());
  const page = Array.isArray(list) ? list.find((p) => lookupName(p.title) === name) : null;
  return (page?.other_names || []).filter((s) => typeof s === 'string' && s.trim());
}

/** Picks a name that reads as Chinese when there is one (Han characters, no kana). */
export function bestChineseName(names) {
  const han = (s) => /[一-鿿]/.test(s);
  const kana = (s) => /[぀-ヿ]/.test(s);
  return names.find((s) => han(s) && !kana(s)) || '';
}

export function countText(n) {
  if (!Number.isFinite(n)) return '';
  if (n >= 10000) return `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)} 万`;
  return String(n);
}

/** One line about a looked-up tag, e.g. "Danbooru · 角色 · 2.1 万张". */
export function describe(info) {
  if (!info) return '';
  if (info.missing) return 'Danbooru 上没有这个 Tag（可能拼错了，或者是 NovelAI 自己的写法）';
  return `Danbooru · ${DB_CATEGORY[info.category] || '普通'} · ${countText(info.count)} 张${info.deprecated ? ' · 已弃用' : ''}`;
}
