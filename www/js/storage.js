// Keeping the app small over months of use:
// - old images are re-encoded as high-quality WebP (about a tenth of the PNG), with their
//   generation info kept aside and put back whenever a PNG is handed out;
// - the trash empties itself after a while;
// - reference pictures and Vibe encodings nothing uses any more are removed.
import * as db from './db.js';
import { state, emit, evictThumbUrl } from './store.js';
import { readPngDeep, extractTextChunks, textChunks, insertChunks, isPng } from './png.js';

const DAY = 86400000;
export const WEBP_QUALITY = 0.92;

export const isCompressed = (rec) => rec?.stored === 'webp';

// ---------- turning stored data back into a PNG ----------
function canvasFor(bmp) {
  const c = document.createElement('canvas');
  c.width = bmp.width;
  c.height = bmp.height;
  return c;
}
const toBlob = (c, type, q) => new Promise((r) => c.toBlob(r, type, q));

/** PNG bytes for a stored row: the original, or the compressed picture re-encoded with its info. */
export async function rowToPng(row) {
  if (!row) return null;
  const head = new Uint8Array(await row.png.slice(0, 9).arrayBuffer());
  if (isPng(head)) return new Uint8Array(await row.png.arrayBuffer());
  let bmp, c;
  try {
    bmp = await createImageBitmap(row.png);
    c = canvasFor(bmp);
    c.getContext('2d').drawImage(bmp, 0, 0);
    const png = await toBlob(c, 'image/png');
    if (!png) throw new Error('图片太大，手机内存不够');
    const out = new Uint8Array(await png.arrayBuffer());
    return row.meta?.length ? insertChunks(out, row.meta) : out;
  } finally {
    bmp?.close?.();
    if (c) c.width = c.height = 0;
  }
}

/** Any image blob as a PNG blob (NovelAI endpoints that take raw bytes expect PNG). */
export async function asPngBlob(blob) {
  const head = new Uint8Array(await blob.slice(0, 9).arrayBuffer());
  if (isPng(head)) return blob;
  let bmp, c;
  try {
    bmp = await createImageBitmap(blob);
    c = canvasFor(bmp);
    c.getContext('2d').drawImage(bmp, 0, 0);
    return await toBlob(c, 'image/png');
  } finally {
    bmp?.close?.();
    if (c) c.width = c.height = 0;
  }
}

// ---------- compression ----------
export function compressCandidate(rec, s = state.settings, now = Date.now(), { all = false } = {}) {
  if (!rec || isCompressed(rec) || rec.noCompress) return false;
  if (s.storeKeepFavorites !== false && rec.favorite) return false;
  if (all) return true;
  const days = Number(s.storeCompressAfter) || 0;
  if (!days) return false;
  return now - rec.createdAt >= days * DAY;
}

/** Re-encodes one stored image. Returns the bytes saved (0 when it was skipped). */
export async function compressImage(rec) {
  const row = await db.get('blobs', rec.id);
  if (!row?.png) return 0;
  const bytes = new Uint8Array(await row.png.arrayBuffer());
  if (!isPng(bytes)) return 0;
  // the generation info: the PNG's own text chunks, or (for info hidden in the alpha channel) rebuilt ones
  let meta = extractTextChunks(bytes);
  if (!meta.length) {
    const info = await readPngDeep(bytes);
    if (info?.hidden) meta = textChunks(info.text);
  }
  let bmp, c, webp;
  try {
    bmp = await createImageBitmap(row.png);
    c = canvasFor(bmp);
    c.getContext('2d').drawImage(bmp, 0, 0);
    webp = await toBlob(c, 'image/webp', WEBP_QUALITY);
  } finally {
    bmp?.close?.();
    if (c) c.width = c.height = 0;
  }
  const before = row.png.size;
  if (!state.images.some((x) => x.id === rec.id)) return 0;
  if (!webp || webp.type !== 'image/webp' || webp.size + meta.length > before * 0.85) {
    // not supported here, or not worth it: never try this image again
    if (await db.replaceImageData({ ...rec, noCompress: true }, null)) rec.noCompress = true;
    return 0;
  }
  const next = { ...rec, stored: 'webp', originalSize: rec.originalSize || before, size: webp.size + meta.length, compressedAt: Date.now() };
  delete next.tags;
  if (!(await db.replaceImageData(next, { ...row, png: webp, meta }))) return 0;
  if (!row.thumb) evictThumbUrl(rec.id);
  delete rec.tags;
  Object.assign(rec, next);
  return before - next.size;
}

// ---------- usage ----------
export async function usage() {
  const images = state.images;
  const sum = (list) => list.reduce((n, r) => n + (r.size || 0), 0);
  const live = images.filter((r) => !r.trashed);
  const trash = images.filter((r) => r.trashed);
  const original = live.filter((r) => !isCompressed(r));
  const compressed = live.filter(isCompressed);
  let refsBytes = 0;
  let refsCount = 0;
  await db.forEach('blobs', (row, key) => {
    if (typeof key !== 'string' || !key.startsWith('ref_')) return;
    refsBytes += (row?.png?.size || 0) + (row?.thumb?.size || 0);
    refsCount++;
  });
  let vibeBytes = 0;
  let vibeCount = 0;
  await db.forEach('vibes', (v) => {
    vibeBytes += (v.encoding?.length || 0) * 0.75;
    vibeCount++;
  });
  const est = await navigator.storage?.estimate?.().catch(() => null);
  const pending = live.filter((r) => compressCandidate(r, state.settings, Date.now(), { all: true }));
  return {
    total: est?.usage ?? null,
    quota: est?.quota ?? null,
    original: { count: original.length, bytes: sum(original) },
    compressed: { count: compressed.length, bytes: sum(compressed), before: compressed.reduce((n, r) => n + (r.originalSize || r.size || 0), 0) },
    trash: { count: trash.length, bytes: sum(trash) },
    refs: { count: refsCount, bytes: refsBytes },
    vibes: { count: vibeCount, bytes: vibeBytes },
    compressible: { count: pending.length, bytes: sum(pending) },
  };
}

// ---------- removing what nothing uses ----------
let cleanupSuspensions = 0;

/** A restore writes blobs before publishing all of their owners to app state. */
export function suspendCleanup() {
  cleanupSuspensions++;
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    cleanupSuspensions--;
  };
}

export function referencedKeys() {
  const keys = new Set();
  const add = (d) => {
    if (!d) return;
    if (d.base?.key) keys.add(d.base.key);
    for (const r of d.vibes || []) if (r.key) keys.add(r.key);
    for (const r of d.precise || []) if (r.key) keys.add(r.key);
  };
  add(state.draft);
  for (const img of state.images) add(img.draft); // trashed images too: they can be restored
  for (const m of state.materials) if (m.kind === 'vibe' && m.imageKey) keys.add(m.imageKey); // Vibe library pictures
  for (const job of state.queue) add(job.draft);
  return keys;
}

export async function cleanupOrphans() {
  const skipped = { refs: 0, vibes: 0, freed: 0 };
  if (cleanupSuspensions) return skipped;
  let used = referencedKeys();
  let images = new Set(state.images.map((r) => r.id));
  const candidates = new Map();
  const orphan = (k) => (k.startsWith('ref_') && !used.has(k)) ||
    (k.startsWith('img_') && !images.has(k) && !used.has(k)) ||
    (k === 'theme_bg' && !state.settings.bgImage);
  let freed = 0;
  await db.forEach('blobs', (row, k) => {
    if (typeof k !== 'string') return;
    if (orphan(k)) candidates.set(k, (row?.png?.size || 0) + (row?.thumb?.size || 0) + (row?.meta?.byteLength || 0));
  });
  // The UI may have added an image or a reference while the cursor was running.
  used = referencedKeys();
  images = new Set(state.images.map((r) => r.id));
  const blobKeys = [...candidates.keys()].filter(orphan);
  for (const k of blobKeys) freed += candidates.get(k);
  if (cleanupSuspensions) return skipped;
  await db.deleteMany('blobs', blobKeys);
  const vibeKeys = [];
  await db.forEach('vibes', (v) => {
    if (!used.has(String(v.id).split('|')[0])) {
      vibeKeys.push(v.id);
      freed += (v.encoding?.length || 0) * 0.75;
    }
  });
  if (cleanupSuspensions) return { refs: blobKeys.length, vibes: 0, freed: blobKeys.reduce((n, k) => n + candidates.get(k), 0) };
  await db.deleteMany('vibes', vibeKeys);
  return { refs: blobKeys.length, vibes: vibeKeys.length, freed };
}

export async function emptyExpiredTrash(now = Date.now()) {
  const days = Number(state.settings.trashAutoDays) || 0;
  const stamp = [];
  const expired = [];
  for (const img of state.images) {
    if (!img.trashed) continue;
    if (!img.trashedAt) {
      img.trashedAt = now; // trashed before this version: the countdown starts today
      stamp.push(img);
    } else if (days && now - img.trashedAt >= days * DAY) expired.push(img);
  }
  if (stamp.length) await db.putMany('images', stamp);
  if (!expired.length) return { count: 0, freed: 0 };
  const freed = expired.reduce((n, r) => n + (r.size || 0), 0);
  const { deleteForever } = await import('./store.js');
  await deleteForever(expired.map((r) => r.id));
  return { count: expired.length, freed };
}

// ---------- the background tidy-up ----------
let running = null;

/**
 * Runs the storage policy. In the background (default) it works through one image at a time
 * with pauses and gives way while images are being generated.
 */
export function maintain({ all = false, foreground = false, onProgress } = {}) {
  if (running) return running;
  running = (async () => {
    const result = { compressed: 0, saved: 0, trash: 0, orphans: 0, freed: 0 };
    try {
      const t = await emptyExpiredTrash();
      result.trash = t.count;
      result.freed += t.freed;
      const list = state.images.filter((r) => compressCandidate(r, state.settings, Date.now(), { all })).sort((a, b) => a.createdAt - b.createdAt);
      for (let i = 0; i < list.length; i++) {
        if (!foreground) {
          // give way to generating and to the user
          while (state.running) await new Promise((r) => setTimeout(r, 5000));
          await new Promise((r) => setTimeout(r, 250));
        }
        const rec = state.images.find((x) => x.id === list[i].id);
        if (!rec || !compressCandidate(rec, state.settings, Date.now(), { all })) continue;
        try {
          const saved = await compressImage(rec);
          if (saved > 0) {
            result.compressed++;
            result.saved += saved;
          }
        } catch (e) {
          console.warn('compress failed', rec.id, e);
        }
        onProgress?.(i + 1, list.length);
      }
      const tagged = state.images.filter((r) => 'tags' in r);
      if (tagged.length) {
        await db.stripImageTags();
        for (const r of tagged) delete r.tags;
      }
      const o = await cleanupOrphans();
      result.orphans = o.refs + o.vibes;
      result.freed += o.freed + result.saved;
      if (result.compressed || result.trash) emit('library', {});
      emit('storage', result);
      return result;
    } finally {
      running = null;
    }
  })();
  return running;
}

let timer = null;
/** Schedules a background tidy-up (at start-up and after generating). */
export function scheduleMaintenance(delay = 8000) {
  clearTimeout(timer);
  timer = setTimeout(() => maintain().catch((e) => console.warn('maintenance', e)), delay);
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024 * 1024) return `${Math.max(0, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}
