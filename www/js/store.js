// App state: settings, the workbench draft, the image library and the generation queue.
import { MODEL_KEY, storedEncoding } from './vibefile.js';
import * as db from './db.js';
import * as nai from './nai.js';
import { DEFAULT_DRAFT, normalizeDraft, MODELS } from './models.js';
import { readPngDeep, summaryFromMeta, metaToDraft } from './png.js';
import { keepScreenOn, bytesToBase64 } from './native.js';
import { rowToPng } from './storage.js';

export const DEFAULT_SETTINGS = {
  connection: 'official',
  token: '',
  relayUrl: '',
  relayKey: '',
  aiUrl: '',
  aiKey: '',
  aiModel: '',
  confirmCost: true,
  keepAwake: true,
  theme: 'dark',
  accent: '',
  customBg: '',
  bgImage: false,
  bgDim: 0.55,
  bgBlur: 0,
  librarySort: 'new',
  storeCompressAfter: 30,
  storeKeepFavorites: true,
  trashAutoDays: 30,
  promptMode: 'chips',
  showTranslation: true,
  tagColors: true,
  danbooru: true,
  nsfwBlur: false,
  nsfwMode: 'nsfw',
  nsfwWords: null,
  autoSave: true,
};

const listeners = new Map();
export function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => listeners.get(event).delete(fn);
}
export function emit(event, data) {
  for (const fn of listeners.get(event) || []) {
    try {
      fn(data);
    } catch (e) {
      console.error(e);
    }
  }
}

export const state = {
  settings: { ...DEFAULT_SETTINGS },
  draft: structuredClone(DEFAULT_DRAFT),
  images: [],
  collections: [],
  materials: [],
  subscription: null,
  queue: [],
  queuePaused: false,
  running: false,
  stageId: null,
  promptModes: {},
};

export async function init() {
  state.settings = { ...DEFAULT_SETTINGS, ...(await db.kvGet('settings', {})) };
  state.draft = normalizeDraft({ ...structuredClone(DEFAULT_DRAFT), ...(await db.kvGet('draft', {})) });
  state.subscription = await db.kvGet('subscription', null);
  state.promptModes = (await db.kvGet('promptModes', {})) || {};
  state.images = (await db.all('images')).sort((a, b) => b.createdAt - a.createdAt);
  state.collections = (await db.all('collections')).sort((a, b) => a.createdAt - b.createdAt);
  state.materials = (await db.all('materials')).sort((a, b) => a.createdAt - b.createdAt);
  state.stageId = (await db.kvGet('stageId', null)) || state.images.find((i) => !i.trashed)?.id || null;
  // what was still waiting before the app closed comes back, paused until 继续
  const saved = await db.kvGet('queue', null);
  if (saved?.jobs?.length) {
    const batches = {};
    for (const [k, d] of Object.entries(saved.batches || {})) {
      batches[k] = normalizeDraft({ ...structuredClone(DEFAULT_DRAFT), ...d });
    }
    state.queue = saved.jobs.map((j) => ({
      ...j,
      draft: batches[j.batch] || normalizeDraft({ ...structuredClone(DEFAULT_DRAFT), ...(j.draft || {}) }),
      status: j.status === 'held' ? 'held' : 'queued',
      error: '',
    }));
    state.queuePaused = true;
  }
}

export async function saveSettings(patch) {
  // a new default display mode applies to every prompt box again
  if ('promptMode' in patch && patch.promptMode !== state.settings.promptMode) {
    state.promptModes = {};
    db.kvSet('promptModes', {});
  }
  Object.assign(state.settings, patch);
  await db.kvSet('settings', state.settings);
  emit('settings', state.settings);
}

let draftTimer;
export function setDraft(patch, { silent = false } = {}) {
  Object.assign(state.draft, patch);
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => db.kvSet('draft', state.draft), 300);
  if (!silent) emit('draft', state.draft);
}
export function replaceDraft(draft) {
  state.draft = normalizeDraft({ ...structuredClone(DEFAULT_DRAFT), ...structuredClone(draft) });
  db.kvSet('draft', state.draft);
  emit('draft', state.draft);
  emit('draft:replace', state.draft);
}

// ---------- library ----------

const urlCache = new Map();
const pendingThumbs = new Map();
export async function blobs(id) {
  return db.get('blobs', id);
}
const URL_CACHE_MAX = 180;
export function thumbUrl(id) {
  if (urlCache.has(id)) {
    const u = urlCache.get(id);
    urlCache.delete(id); // keep the most recently used at the end
    urlCache.set(id, u);
    return Promise.resolve(u);
  }
  if (pendingThumbs.has(id)) return pendingThumbs.get(id);
  const pending = db.get('blobs', id).then((b) => {
    // A deleted image can finish loading after its cache entry was removed.
    if (!b || pendingThumbs.get(id) !== pending) return '';
    const url = URL.createObjectURL(b.thumb || b.png);
    urlCache.set(id, url);
    if (urlCache.size > URL_CACHE_MAX) {
      const [oldId, oldUrl] = urlCache.entries().next().value;
      urlCache.delete(oldId);
      setTimeout(() => URL.revokeObjectURL(oldUrl), 10000);
    }
    return url;
  }).finally(() => {
    if (pendingThumbs.get(id) === pending) pendingThumbs.delete(id);
  });
  pendingThumbs.set(id, pending);
  return pending;
}
export function evictThumbUrl(id) {
  pendingThumbs.delete(id);
  const u = urlCache.get(id);
  if (u) {
    urlCache.delete(id);
    setTimeout(() => URL.revokeObjectURL(u), 3000);
  }
}
export function trimMemory({ keep = 48 } = {}) {
  const limit = Math.max(0, keep);
  while (urlCache.size > limit) {
    const [oldId, oldUrl] = urlCache.entries().next().value;
    urlCache.delete(oldId);
    if (limit === 0) URL.revokeObjectURL(oldUrl);
    else setTimeout(() => URL.revokeObjectURL(oldUrl), 3000);
  }
  emit('memory:trim', { keep: limit });
}
if (typeof window !== 'undefined') {
  window.__onTrimMemory = (level = 15) => trimMemory({ keep: level >= 40 ? 0 : 36 });
}
export async function fullUrl(id) {
  const b = await db.get('blobs', id);
  return b ? URL.createObjectURL(b.png) : '';
}
/** PNG bytes with generation info (compressed images are turned back into PNG). */
export async function pngBytes(id) {
  return rowToPng(await db.get('blobs', id));
}

export function imageById(id) {
  return state.images.find((i) => i.id === id);
}

/** Stores a PNG in the library. extra: {source, draft, picks, name, parentId} */
export async function addImage(png, extra = {}) {
  const bytes = png instanceof Uint8Array ? png : new Uint8Array(await png.arrayBuffer());
  const blob = new Blob([bytes], { type: 'image/png' });
  const info = (await readPngDeep(bytes)) || {};
  const sum = summaryFromMeta(info);
  const { thumb, width, height } = await nai.makeThumb(blob);
  const record = {
    id: db.uid('img_'),
    createdAt: Date.now(),
    name: extra.name || '',
    width,
    height,
    model: sum.model || extra.draft?.model || '',
    medium: sum.medium,
    seed: sum.seed ?? extra.seed ?? null,
    prompt: sum.prompt || '',
    negative: sum.negative || '',
    characters: sum.characters || [],
    steps: sum.steps,
    scale: sum.scale,
    sampler: sum.sampler,
    hasMeta: !!info.comment || !!info.text?.Description,
    source: extra.source || 'import',
    draft: extra.draft ? structuredClone(extra.draft) : null,
    picks: extra.picks || [],
    parentId: extra.parentId || null,
    favorite: false,
    trashed: false,
    collections: [],
    size: bytes.length,
  };
  await db.saveImage(record, blob, thumb);
  state.images.unshift(record);
  emit('library', { added: record });
  return record;
}

export async function updateImages(ids, patch) {
  const set = new Set(ids);
  const changed = [];
  for (const img of state.images) {
    if (!set.has(img.id)) continue;
    Object.assign(img, typeof patch === 'function' ? patch(img) : patch);
    if (img.trashed && !img.trashedAt) img.trashedAt = Date.now();
    if (!img.trashed) delete img.trashedAt;
    changed.push(img);
  }
  await db.putMany('images', changed);
  emit('library', { changed });
}

export async function deleteForever(ids) {
  const set = new Set(ids);
  await db.deleteImages(ids);
  state.images = state.images.filter((i) => !set.has(i.id));
  for (const id of ids) {
    pendingThumbs.delete(id);
    const u = urlCache.get(id);
    if (u) URL.revokeObjectURL(u);
    urlCache.delete(id);
  }
  emit('library', { removed: ids });
}

export async function imageToDraft(record) {
  if (record.draft) {
    const draft = structuredClone(record.draft);
    delete draft.quickApplyId;
    return draft;
  }
  const bytes = await pngBytes(record.id);
  const draft = metaToDraft(await readPngDeep(bytes));
  return draft;
}

export async function addCollection(name) {
  const c = { id: db.uid('col_'), name, createdAt: Date.now() };
  await db.put('collections', c);
  state.collections.push(c);
  emit('collections');
  return c;
}
export async function renameCollection(id, name) {
  const c = state.collections.find((x) => x.id === id);
  if (!c) return;
  c.name = name;
  await db.put('collections', c);
  emit('collections');
}
export async function removeCollection(id) {
  await db.del('collections', id);
  state.collections = state.collections.filter((c) => c.id !== id);
  await updateImages(
    state.images.filter((i) => i.collections?.includes(id)).map((i) => i.id),
    (img) => ({ collections: img.collections.filter((c) => c !== id) }),
  );
  emit('collections');
}

// ---------- materials ----------
export async function saveMaterial(m) {
  m.id ||= db.uid('mat_');
  m.createdAt ||= Date.now();
  await db.put('materials', m);
  const i = state.materials.findIndex((x) => x.id === m.id);
  if (i >= 0) state.materials[i] = m;
  else state.materials.push(m);
  emit('materials');
  return m;
}
export async function deleteMaterial(id) {
  await db.del('materials', id);
  state.materials = state.materials.filter((m) => m.id !== id);
  emit('materials');
}
export const pools = () => state.materials.filter((m) => m.kind === 'pool');

// ---------- subscription ----------
export async function refreshSubscription() {
  const sub = await nai.subscription(state.settings);
  state.subscription = sub;
  await db.kvSet('subscription', sub);
  emit('subscription', sub);
  return sub;
}

// ---------- references ----------
/** Reference images are kept in the blobs store under ref_ ids. */
/** Stores a reference picture once: the same picture added again reuses the stored copy. */
export async function storeReference(blob) {
  let id = null;
  try {
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    id = 'ref_' + [...new Uint8Array(digest).slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const have = await db.get('blobs', id);
    if (have?.png) {
      if (have.width && have.height) return { key: id, width: have.width, height: have.height };
      const bmp = await createImageBitmap(have.png);
      try {
        return { key: id, width: bmp.width, height: bmp.height };
      } finally {
        bmp.close?.();
      }
    }
  } catch {
    id = null;
  }
  id ||= db.uid('ref_');
  const { thumb, width, height } = await nai.makeThumb(blob, 320);
  await db.put('blobs', { id, png: blob, thumb, width, height });
  return { key: id, width, height };
}
export async function referenceBlob(key) {
  if (!key) return null;
  return (await db.get('blobs', key))?.png || null;
}

/** For a Vibe from the library: { entry, encoding } (encoding null when it still has to be made). */
function libraryVibe(ref, model) {
  if (!ref.vibe) return null;
  const entry = state.materials.find((m) => m.id === ref.vibe && m.kind === 'vibe');
  if (!entry) throw new nai.ApiError('Vibe 库里的这一项已经删掉了，请重新选');
  const encoding = storedEncoding(entry, model, ref.info ?? 1);
  if (!encoding && !entry.imageKey) throw new nai.ApiError(`「${entry.name}」没有 ${MODELS[model]?.name || model} 的编码，也没带原图，换回它编码时的模型`);
  return { entry, encoding };
}

async function vibeCacheKey(ref, model) {
  return `${ref.key}|${model}|${ref.info ?? 1}`;
}

export const helpers = {
  get pools() {
    return pools();
  },
  async baseImage(base, width, height, model) {
    const blob = await referenceBlob(base.key);
    if (!blob) throw new nai.ApiError('底图不见了，请重新选择');
    return nai.prepareBaseImage(blob, width, height, model);
  },
  async vibeCached(ref, model) {
    const lib = libraryVibe(ref, model);
    if (lib) return lib.encoding;
    if (!ref.key) return null;
    const row = await db.get('vibes', await vibeCacheKey(ref, model));
    return row?.encoding || null;
  },
  async vibeEncoding(ref, model, signal) {
    const lib = libraryVibe(ref, model);
    if (lib?.encoding) return lib.encoding;
    if (lib?.entry && lib.entry.imageKey) {
      // a library entry with its picture: encode once for this model and keep it in the entry
      const blob = await referenceBlob(lib.entry.imageKey);
      if (!blob) throw new nai.ApiError(`「${lib.entry.name}」的参考图不见了`);
      const encoding = await nai.encodeVibe(state.settings, await nai.referenceImage(blob), model, ref.info ?? 1, { signal });
      const key = MODEL_KEY[model];
      lib.entry.encodings = { ...(lib.entry.encodings || {}), [key]: { ...(lib.entry.encodings?.[key] || {}), ['i' + (ref.info ?? 1)]: { encoding, params: { information_extracted: ref.info ?? 1 } } } };
      await saveMaterial(lib.entry);
      return encoding;
    }
    const k = await vibeCacheKey(ref, model);
    const row = await db.get('vibes', k);
    if (row?.encoding) return row.encoding;
    const blob = await referenceBlob(ref.key);
    if (!blob) throw new nai.ApiError('Vibe 参考图不见了，请重新添加');
    const image = await nai.referenceImage(blob);
    const encoding = await nai.encodeVibe(state.settings, image, model, ref.info ?? 1, { signal });
    await db.put('vibes', { id: k, encoding, createdAt: Date.now() });
    return encoding;
  },
  async preciseImage(ref, model) {
    const blob = await referenceBlob(ref.key);
    if (!blob) throw new nai.ApiError('精确参考图不见了，请重新添加');
    return nai.preciseImage(blob, model);
  },
};

export async function estimateDraft(draft = state.draft, count = 1) {
  const built = await nai.buildRequest(draft, helpers, { dryRun: true, seed: 1 });
  return nai.estimate(built.request, state.subscription, count, built.pendingEncodes);
}

// ---------- generation queue ----------
// A batch is one press of 生成 (its N pictures, one job each). Pictures go out one at a time, batch by
// batch; a batch can be held, recounted, moved or removed while it waits. The queue can be paused.
let jobSeq = 0;
let currentAbort = null;
const uid = (p) => p + Date.now().toString(36) + (++jobSeq).toString(36);
const isPending = (j) => j.status === 'queued' || j.status === 'held';

function newJob(draft, seed, batch, status = 'queued', shared = false) {
  return { id: uid('job'), batch, draft: shared ? draft : structuredClone(draft), seed, status, error: '', createdAt: Date.now() };
}

let persistTimer;
function queueChanged() {
  emit('queue');
  clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    const batches = {};
    const jobs = state.queue.filter(isPending).map(({ id, batch, draft, seed, status, createdAt }) => {
      if (batch && draft && !batches[batch]) batches[batch] = draft;
      return { id, batch, ...(batch ? {} : { draft }), seed, status, createdAt };
    });
    db.kvSet('queue', { batches, jobs, paused: state.queuePaused });
  }, 250);
}

/** Adds count pictures as one batch. start: false pauses the queue first, so nothing goes out yet. */
export function enqueue(draft, count, seedBase = null, { start = true } = {}) {
  const batch = uid('b');
  const shared = structuredClone(draft);
  const jobs = Array.from({ length: count }, () => newJob(shared, seedBase, batch, 'queued', true));
  state.queue.push(...jobs);
  if (!start) state.queuePaused = true;
  queueChanged();
  run();
  return jobs;
}

/** Stops everything: the picture being made and all waiting ones. Returns an undo for the waiting ones. */
export function cancelQueued() {
  const waiting = state.queue.filter(isPending);
  const was = waiting.map((j) => j.status);
  const drafts = waiting.map((j) => j.draft);
  const positions = waiting.map((j) => state.queue.indexOf(j));
  for (const j of waiting) j.status = 'cancelled';
  currentAbort?.abort();
  queueChanged();
  return () => {
    waiting.forEach((j, i) => {
      if (j.status !== 'cancelled') return;
      j.draft = drafts[i];
      j.status = was[i];
      // Finished-job trimming may have cleared or removed this cancelled job.
      if (!state.queue.includes(j)) state.queue.splice(Math.min(positions[i], state.queue.length), 0, j);
    });
    queueChanged();
    run();
  };
}

/** Skips the picture being made; the rest carry on. */
export function skipCurrent() {
  currentAbort?.abort();
}

export function pauseQueue() {
  state.queuePaused = true;
  queueChanged();
}
export function resumeQueue() {
  state.queuePaused = false;
  queueChanged();
  run();
}

export function queueSummary() {
  const active = state.queue.filter((j) => j.status === 'queued' || j.status === 'running');
  const held = state.queue.filter((j) => j.status === 'held').length;
  const done = state.queue.filter((j) => j.status === 'done').length;
  return { active: active.length, held, waiting: state.queue.filter((j) => j.status === 'queued').length, running: state.queue.find((j) => j.status === 'running'), done, total: state.queue.length, paused: state.queuePaused };
}

/** Batches that still have something to do, in the order they will run. */
export function queueBatches() {
  const map = new Map();
  state.queue.forEach((j, index) => {
    if (j.op || !j.batch) return;
    let b = map.get(j.batch);
    if (!b) map.set(j.batch, (b = { id: j.batch, draft: j.draft, queued: 0, held: 0, done: 0, failed: 0, running: null, order: Infinity }));
    if (j.status === 'queued') b.queued++;
    else if (j.status === 'held') b.held++;
    else if (j.status === 'running') b.running = j;
    else if (j.status === 'done') b.done++;
    else if (j.status === 'failed') b.failed++;
    if (isPending(j)) b.order = Math.min(b.order, index);
    if (j.status === 'running') b.order = -1;
  });
  return [...map.values()].filter((b) => b.running || b.queued || b.held).sort((a, b) => a.order - b.order);
}

function rebuild(order) {
  const pendingBy = new Map();
  for (const j of state.queue) if (isPending(j)) (pendingBy.get(j.batch) || pendingBy.set(j.batch, []).get(j.batch)).push(j);
  state.queue = [...state.queue.filter((j) => !isPending(j)), ...order.flatMap((id) => pendingBy.get(id) || [])];
}

/** Moves a waiting batch up (-1) or down (+1). */
export function moveBatch(id, delta) {
  const ids = queueBatches().filter((b) => b.queued || b.held).map((b) => b.id);
  const i = ids.indexOf(id);
  const k = i + delta;
  if (i < 0 || k < 0 || k >= ids.length) return;
  [ids[i], ids[k]] = [ids[k], ids[i]];
  rebuild(ids);
  queueChanged();
}

/** Sets how many pictures of a batch are still to be made (0 removes the rest). */
export function setBatchCount(id, n) {
  n = Math.max(0, Math.min(100, Math.round(n)));
  const pending = state.queue.filter((j) => j.batch === id && isPending(j));
  const sample = pending[0] || state.queue.find((j) => j.batch === id);
  if (!sample) return;
  if (n > pending.length) {
    const status = pending.length && pending.every((j) => j.status === 'held') ? 'held' : 'queued';
    const shared = structuredClone(sample.draft);
    const extra = Array.from({ length: n - pending.length }, () => newJob(shared, sample.seed, id, status, true));
    const last = pending.at(-1) || state.queue.findLast((j) => j.batch === id);
    state.queue.splice(state.queue.indexOf(last) + 1, 0, ...extra);
  } else {
    const drop = new Set(pending.slice(n));
    state.queue = state.queue.filter((j) => !drop.has(j));
  }
  queueChanged();
  run();
}

/** Holds a batch (it is skipped until let go) or lets it go again. */
export function holdBatch(id, hold) {
  for (const j of state.queue) if (j.batch === id && isPending(j)) j.status = hold ? 'held' : 'queued';
  queueChanged();
  if (!hold) run();
}

/** Removes what is still waiting in a batch. Returns an undo. */
export function removeBatch(id) {
  const gone = state.queue.filter((j) => j.batch === id && isPending(j));
  if (!gone.length) return () => {};
  const at = state.queue.indexOf(gone[0]);
  const next = state.queue.slice(at).find((j) => isPending(j) && j.batch !== id);
  state.queue = state.queue.filter((j) => !gone.includes(j));
  queueChanged();
  return () => {
    const i = next ? state.queue.indexOf(next) : -1;
    if (i >= 0) state.queue.splice(i, 0, ...gone);
    else state.queue.push(...gone);
    queueChanged();
    run();
  };
}

/** Puts a failed picture back in the queue (as a new batch of one). */
export function retryJob(job) {
  job.dismissed = true;
  return enqueue(job.draft, 1, job.seed ?? null, { start: !state.queuePaused });
}

function trimFinishedQueue(maxDone = 24) {
  const liveBatches = new Set();
  for (const j of state.queue) {
    if (j.batch && (j.status === 'queued' || j.status === 'running' || j.status === 'held')) liveBatches.add(j.batch);
  }
  const removable = [];
  const failedKeep = new Set(
    state.queue.filter((j) => j.status === 'failed' && !j.dismissed && j.draft).slice(-5),
  );
  for (const j of state.queue) {
    if (j.status === 'queued' || j.status === 'running' || j.status === 'held') continue;
    if (j.batch && liveBatches.has(j.batch)) continue;
    if (failedKeep.has(j)) continue;
    if (j.status !== 'failed') j.draft = null;
    removable.push(j);
  }
  if (removable.length > maxDone) {
    const drop = new Set(removable.slice(0, removable.length - maxDone));
    state.queue = state.queue.filter((j) => !drop.has(j));
  }
}

async function run() {
  if (state.running) return;
  state.running = true;
  if (state.settings.keepAwake) keepScreenOn(true);
  let generatedInRun = 0;
  try {
    while (true) {
      const job = state.queuePaused ? null : state.queue.find((j) => j.status === 'queued');
      if (!job) break;
      job.status = 'running';
      job.startedAt = Date.now();
      queueChanged();
      currentAbort = new AbortController();
      try {
        const built = await nai.buildRequest(job.draft, helpers, { seed: job.seed ?? undefined, signal: currentAbort.signal });
        job.seedUsed = built.seed;
        const png = await nai.generate(state.settings, built.request, { signal: currentAbort.signal });
        const record = await addImage(png, {
          source: 'generate',
          draft: job.draft,
          picks: built.picks,
          seed: built.seed,
        });
        job.status = 'done';
        job.imageId = record.id;
        setStage(record.id);
        emit('generated', record);
        if (++generatedInRun % 15 === 0) trimMemory({ keep: 96 });
        if (state.subscription && !built.request.model.includes('pending')) refreshSubscriptionQuietly();
      } catch (e) {
        job.status = e.message === '已取消' ? 'cancelled' : 'failed';
        job.error = e.message;
        emit('job-error', { job, error: e });
        // a problem every picture would hit (token, Anlas…): pause instead of burning through the queue
        if (e.fatal && state.queue.some((j) => j.status === 'queued')) state.queuePaused = true;
      } finally {
        currentAbort = null;
        trimFinishedQueue();
        queueChanged();
      }
    }
  } finally {
    state.running = false;
    keepScreenOn(false);
    trimFinishedQueue();
    queueChanged();
  }
}

let subTimer;
function refreshSubscriptionQuietly() {
  clearTimeout(subTimer);
  subTimer = setTimeout(() => refreshSubscription().catch(() => {}), 1500);
}

export function setStage(id) {
  state.stageId = id;
  db.kvSet('stageId', id);
  emit('stage', id);
}

/** Runs a one-off operation (director tool / upscale) and stores results in the library. */
export async function runOperation(label, fn, parent, extra = {}) {
  const job = { id: uid('op'), label, status: 'running', createdAt: Date.now(), op: true };
  state.queue.push(job);
  emit('queue');
  if (state.settings.keepAwake) keepScreenOn(true);
  try {
    const pngs = await fn();
    let last;
    for (const png of pngs) {
      last = await addImage(png, { source: label, draft: parent?.draft || null, parentId: parent?.id, name: label, ...extra });
    }
    job.status = 'done';
    job.imageId = last?.id;
    if (last) setStage(last.id);
    refreshSubscriptionQuietly();
    return last;
  } catch (e) {
    job.status = 'failed';
    job.error = e.message;
    throw e;
  } finally {
    if (!state.running) keepScreenOn(false);
    trimFinishedQueue();
    emit('queue');
  }
}

export { MODELS, bytesToBase64 };

// ---------- per-box text / tag display ----------
/** Display mode of one prompt box ('chips' or 'text'); falls back to the default in settings. */
export function promptModeOf(key) {
  return (key && state.promptModes[key]) || state.settings.promptMode;
}
export function setPromptMode(key, mode) {
  if (!key) return;
  if (mode === state.settings.promptMode) delete state.promptModes[key];
  else state.promptModes[key] = mode;
  // keep the stored map small: drop boxes of characters that no longer exist
  const live = new Set((state.draft.characters || []).flatMap((c, i) => [`char:${c.id || i}`, `charneg:${c.id || i}`]));
  for (const k of Object.keys(state.promptModes)) if (/^char(neg)?:/.test(k) && !live.has(k)) delete state.promptModes[k];
  db.kvSet('promptModes', state.promptModes);
}
