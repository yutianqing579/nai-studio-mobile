// Keeping the app small over months of use:
// - old images are re-encoded as high-quality WebP (about a tenth of the PNG), with their
//   generation info kept aside and put back whenever a PNG is handed out;
// - the trash empties itself after a while;
// - reference pictures and Vibe encodings nothing uses any more are removed.
import * as db from './db.js';
import { state, emit } from './store.js';
import { readPngDeep, extractTextChunks, textChunks, insertChunks, isPng } from './png.js';

const DAY = 86400000;
export const WEBP_QUALITY = 0.92;

export const isCompressed = (rec) => rec?.stored === 'webp';

// ---------- turning stored data back into a PNG ----------
function canvasFor(bmp) {
  const c = document.createElement('canvas');
  c.width = bmp.width;
  c.height = bmp.height;
  c.getContext('2d').drawImage(bmp, 0, 0);
  return c;
}
const toBlob = (c, type, q) => new Promise((r) => c.toBlob(r, type, q));

/** PNG bytes for a stored row: the original, or the compressed picture re-encoded with its info. */
export async function rowToPng(row) {
  if (!row) return null;
  const bytes = new Uint8Array(await row.png.arrayBuffer());
  if (isPng(bytes)) return bytes;
  const bmp = await createImageBitmap(row.png);
  const png = await toBlob(canvasFor(bmp), 'image/png');
  const out = new Uint8Array(await png.arrayBuffer());
  return row.meta?.length ? insertChunks(out, row.meta) : out;
}

/** Any image blob as a PNG blob (NovelAI endpoints that take raw bytes expect PNG). */
export async function asPngBlob(blob) {
  const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (isPng(head)) return blob;
  return toBlob(canvasFor(await createImageBitmap(blob)), 'image/png');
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
  const bmp = await createImageBitmap(row.png);
  const webp = await toBlob(canvasFor(bmp), 'image/webp', WEBP_QUALITY);
  bmp.close?.();
  const before = row.png.size;
  if (!webp || webp.type !== 'image/webp' || webp.size + meta.length > before * 0.85) {
    // not supported here, or not worth it: never try this image again
    rec.noCompress = true;
    await db.put('images', rec);
    return 0;
  }
  const next = { ...rec, stored: 'webp', originalSize: rec.originalSize || before, size: webp.size + meta.length, compressedAt: Date.now() };
  await db.replaceImageData(next, { ...row, png: webp, meta });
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
  for (const key of await db.keys('blobs')) {
    if (typeof key !== 'string' || !key.startsWith('ref_')) continue;
    const row = await db.get('blobs', key);
    refsBytes += (row?.png?.size || 0) + (row?.thumb?.size || 0);
    refsCount++;
  }
  let vibeBytes = 0;
  const vibes = await db.all('vibes');
  for (const v of vibes) vibeBytes += (v.encoding?.length || 0) * 0.75;
  const est = await navigator.storage?.estimate?.().catch(() => null);
  const pending = live.filter((r) => compressCandidate(r, state.settings, Date.now(), { all: true }));
  return {
    total: est?.usage ?? null,
    quota: est?.quota ?? null,
    original: { count: original.length, bytes: sum(original) },
    compressed: { count: compressed.length, bytes: sum(compressed), before: compressed.reduce((n, r) => n + (r.originalSize || r.size || 0), 0) },
    trash: { count: trash.length, bytes: sum(trash) },
    refs: { count: refsCount, bytes: refsBytes },
    vibes: { count: vibes.length, bytes: vibeBytes },
    compressible: { count: pending.length, bytes: sum(pending) },
  };
}

// ---------- removing what nothing uses ----------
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
  const used = referencedKeys();
  const blobKeys = (await db.keys('blobs')).filter((k) => typeof k === 'string' && k.startsWith('ref_') && !used.has(k));
  let freed = 0;
  for (const k of blobKeys) {
    const row = await db.get('blobs', k);
    freed += (row?.png?.size || 0) + (row?.thumb?.size || 0);
  }
  await db.deleteMany('blobs', blobKeys);
  const vibeKeys = [];
  for (const v of await db.all('vibes')) {
    if (!used.has(String(v.id).split('|')[0])) {
      vibeKeys.push(v.id);
      freed += (v.encoding?.length || 0) * 0.75;
    }
  }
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
