// Vibe library: imported .naiv4vibe / bundle files and pictures, Vibes saved from the workbench, and the
// ones NovelAI wrote into a picture's metadata. Saved encodings are reused, so they cost nothing again.
import { h, icon, sheet, toast, choose, confirmDialog, promptDialog } from './ui.js';
import * as store from './store.js';
import { state } from './store.js';
import * as db from './db.js';
import * as nai from './nai.js';
import { MODELS } from './models.js';
import { pickFiles, saveLargeFile, base64ToBytes, bytesToBase64 } from './native.js';
import { readPngDeep } from './png.js';
import { MODEL_KEY, validVibeDoc, vibeDocsFromJson, sha256Hex, entryModels, fixedInfo, variantInfo } from './vibefile.js';

export const vibeEntries = () => state.materials.filter((m) => m.kind === 'vibe').sort((a, b) => (b.uses || 0) - (a.uses || 0) || b.createdAt - a.createdAt);
export const vibeEntry = (id) => state.materials.find((m) => m.id === id && m.kind === 'vibe');

async function thumbDataUrl(blob) {
  const { thumb } = await nai.makeThumb(blob, 160);
  return `data:${thumb.type || 'image/jpeg'};base64,` + bytesToBase64(new Uint8Array(await thumb.arrayBuffer()));
}

const modelNames = (entry) => entryModels(entry).map((m) => MODELS[m]?.name || m).join('、');
export function entryDesc(entry) {
  const models = modelNames(entry);
  const info = fixedInfo(entry, entryModels(entry)[0]);
  return [entry.imageKey ? '带原图' : '只有编码', models ? `已编码：${models}` : '还没编码', !entry.imageKey && info != null ? `信息提取 ${info}` : ''].filter(Boolean).join(' · ');
}

/** Adds documents to the library; returns { added, skipped: [{ name, reason }] }. */
export async function importDocs(docs, fallbackName) {
  const added = [];
  const skipped = [];
  for (const doc of docs) {
    if (!validVibeDoc(doc)) {
      skipped.push({ name: fallbackName, reason: '不是有效的 Vibe 文件' });
      continue;
    }
    const content = doc.type === 'image' ? doc.image : Object.values(doc.encodings).flatMap(Object.values)[0].encoding;
    const id = 'vib_' + (await sha256Hex(content)).slice(0, 24);
    if (vibeEntry(id)) {
      skipped.push({ name: doc.name || fallbackName, reason: 'Vibe 库里已经有了' });
      continue;
    }
    let imageKey = null;
    let thumb = typeof doc.thumbnail === 'string' && /^data:image\/(png|jpe?g|webp);base64,/i.test(doc.thumbnail) ? doc.thumbnail : null;
    if (doc.type === 'image') {
      const blob = new Blob([base64ToBytes(doc.image)]);
      imageKey = (await store.storeReference(blob)).key;
      thumb ||= await thumbDataUrl(blob).catch(() => null);
    }
    const entry = {
      id,
      kind: 'vibe',
      name: typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim() : fallbackName || `Vibe ${id.slice(4, 12)}`,
      type: doc.type,
      imageKey,
      thumb,
      encodings: structuredClone(doc.encodings || {}),
      importInfo: {
        model: doc.importInfo?.model || null,
        information_extracted: Number.isFinite(doc.importInfo?.information_extracted) ? doc.importInfo.information_extracted : null,
        strength: Number.isFinite(doc.importInfo?.strength) ? doc.importInfo.strength : 0.6,
      },
      createdAt: Date.now(),
    };
    await store.saveMaterial(entry);
    added.push(entry);
  }
  return { added, skipped };
}

/** Picks .naiv4vibe / .naiv4vibebundle files or pictures and adds them to the library. */
export async function importVibeFiles() {
  const files = await pickFiles({ accept: '.naiv4vibe,.naiv4vibebundle,application/json,application/octet-stream,image/*', multiple: true });
  if (!files.length) return [];
  const all = [];
  const skipped = [];
  for (const f of files) {
    const base = f.name.replace(/\.(naiv4vibe|naiv4vibebundle|json|png|jpe?g|webp)$/i, '');
    try {
      let docs;
      if (/^image\//.test(f.type) || /\.(png|jpe?g|webp)$/i.test(f.name)) {
        const bytes = new Uint8Array(await f.arrayBuffer());
        docs = [{ identifier: 'novelai-vibe-transfer', version: 1, type: 'image', image: bytesToBase64(bytes), encodings: {}, name: base, importInfo: { information_extracted: 1, strength: 0.6 } }];
      } else docs = vibeDocsFromJson(await f.text());
      const r = await importDocs(docs, base);
      all.push(...r.added);
      skipped.push(...r.skipped);
    } catch {
      skipped.push({ name: f.name, reason: '读不出来' });
    }
  }
  if (all.length) toast(`导入了 ${all.length} 个 Vibe${skipped.length ? `，跳过 ${skipped.length} 个（${skipped[0].reason}）` : ''}`);
  else if (skipped.length) toast(`没有导入：${skipped[0].reason}`, 'error');
  return all;
}

/** The workbench reference that uses a library entry. */
export function refFor(entry, model) {
  const info = fixedInfo(entry, model) ?? entry.importInfo?.information_extracted ?? 1;
  return { key: entry.imageKey || null, vibe: entry.id, strength: entry.importInfo?.strength ?? 0.6, info: entry.imageKey ? 1 : info };
}

/** Sheet to choose one library entry. Resolves to the entry or null. */
export function pickVibe(title = '从 Vibe 库选') {
  return new Promise((resolve) => {
    let picked = null;
    const list = vibeEntries();
    const s = sheet({
      title,
      content: list.length
        ? h('div.vibe-list', {}, list.map((e) => vibeRow(e, () => {
            picked = e;
            s.close();
          })))
        : h('div.empty', {}, icon('ri-contrast-drop-2-line'), h('div', {}, 'Vibe 库是空的'), h('div.help', {}, '在「素材 → Vibe」里导入 .naiv4vibe 文件或图片。')),
      onClose: () => resolve(picked),
    });
  });
}

export function vibeRow(entry, onClick) {
  return h(
    'button.vibe-row',
    { type: 'button', onclick: onClick, 'data-id': entry.id },
    entry.thumb ? h('img.vibe-thumb', { src: entry.thumb, alt: '' }) : h('div.vibe-thumb', {}, icon('ri-contrast-drop-2-line')),
    h('div.vibe-text', {}, h('div.vibe-name', {}, entry.name), h('div.vibe-desc', {}, entryDesc(entry))),
  );
}

/** Writes an entry as a .naiv4vibe file NovelAI can import. */
export async function exportVibe(entry) {
  let image;
  if (entry.imageKey) {
    const row = await db.get('blobs', entry.imageKey);
    if (row?.png) image = bytesToBase64(new Uint8Array(await row.png.arrayBuffer()));
  }
  const content = image || Object.values(entry.encodings || {}).flatMap(Object.values)[0]?.encoding;
  if (!content) return toast('这一项没有可导出的内容', 'error');
  const doc = {
    identifier: 'novelai-vibe-transfer',
    version: 1,
    type: image ? 'image' : 'encoding',
    image,
    id: await sha256Hex(content),
    encodings: entry.encodings || {},
    name: entry.name,
    thumbnail: entry.thumb || undefined,
    createdAt: entry.createdAt,
    importInfo: { model: entryModels(entry)[0] || 'nai-diffusion-4-5-full', information_extracted: entry.imageKey ? 1 : fixedInfo(entry, entryModels(entry)[0]), strength: entry.importInfo?.strength ?? 0.6 },
  };
  const bytes = new TextEncoder().encode(JSON.stringify(doc));
  const name = `${entry.name.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'vibe'}.naiv4vibe`;
  const r = await saveLargeFile(name, 'application/json', (async function* () {
    yield bytes;
  })());
  const ok = r === 'ok';
  toast(ok ? `已导出：下载/NAI Studio/${name}` : r === 'permission' ? '请允许存储权限后再试' : String(r), ok ? '' : 'error');
}

/** Saves a workbench Vibe (picture + what is already encoded for it) into the library. */
export async function saveRefToLibrary(ref) {
  if (ref.vibe) return toast('它本来就在 Vibe 库里');
  const row = await db.get('blobs', ref.key);
  if (!row?.png) return toast('参考图不见了', 'error');
  const image = bytesToBase64(new Uint8Array(await row.png.arrayBuffer()));
  const encodings = {};
  for (const model of Object.keys(MODEL_KEY)) {
    const cached = await db.get('vibes', `${ref.key}|${model}|${ref.info ?? 1}`);
    if (cached?.encoding) encodings[MODEL_KEY[model]] = { ['i' + (ref.info ?? 1)]: { encoding: cached.encoding, params: { information_extracted: ref.info ?? 1 } } };
  }
  const name = await promptDialog('存进 Vibe 库，名称', `Vibe ${new Date().toLocaleDateString()}`);
  if (name === null) return null;
  const r = await importDocs([{ identifier: 'novelai-vibe-transfer', version: 1, type: 'image', image, encodings, name: name.trim(), importInfo: { strength: ref.strength ?? 0.6, information_extracted: ref.info ?? 1 } }], name.trim());
  if (r.added.length) toast('已存进 Vibe 库');
  else toast(r.skipped[0]?.reason || '没有存进去', r.skipped.length ? '' : 'error');
  return r.added[0] || null;
}

/**
 * Vibes NovelAI wrote into a picture's metadata (their encodings), added to the library.
 * Returns the references to put in the draft, or [] when there are none or the model cannot use them.
 */
export async function embeddedVibeRefs(comment, model) {
  const encs = comment?.reference_image_multiple;
  if (!Array.isArray(encs) || !encs.length || !MODELS[model]?.vibe) return [];
  const infos = comment.reference_information_extracted_multiple || [];
  const strengths = comment.reference_strength_multiple || [];
  const refs = [];
  for (let i = 0; i < encs.length; i++) {
    const encoding = encs[i];
    if (typeof encoding !== 'string' || encoding.length <= 100) continue;
    const info = Number.isFinite(infos[i]) ? infos[i] : 1;
    const doc = {
      identifier: 'novelai-vibe-transfer',
      version: 1,
      type: 'encoding',
      encodings: { [MODEL_KEY[model]]: { unknown: { encoding, params: { information_extracted: info } } } },
      importInfo: { model, information_extracted: info, strength: Number.isFinite(strengths[i]) ? strengths[i] : 0.6 },
    };
    const id = 'vib_' + (await sha256Hex(encoding)).slice(0, 24);
    if (!vibeEntry(id)) await importDocs([{ ...doc, name: `图里的 Vibe ${id.slice(4, 10)}` }], '');
    const entry = vibeEntry(id);
    if (entry) refs.push({ key: null, vibe: entry.id, strength: doc.importInfo.strength, info });
  }
  return refs;
}

/** Vibes written into a library picture's metadata, as references (added to the library on the way). */
export async function imageVibeRefs(rec, model) {
  const info = await readPngDeep(await store.pngBytes(rec.id)).catch(() => null);
  return info?.comment ? embeddedVibeRefs(info.comment, model) : [];
}

/** Puts a library entry into the workbench draft. */
export function useEntryInWorkbench(entry) {
  const d = state.draft;
  if (!MODELS[d.model]?.vibe) return toast('Vibe 目前只在 V4.5 上可用，先把模型切到 V4.5', 'error'), false;
  if (d.precise?.length) return toast('Vibe 和精确参考不能同时用，先去掉精确参考', 'error'), false;
  if (d.vibes.length >= 16) return toast('最多 16 个 Vibe', 'error'), false;
  if (d.vibes.some((r) => r.vibe === entry.id)) return toast('工作台里已经有这个 Vibe 了'), false;
  store.setDraft({ vibes: [...d.vibes, refFor(entry, d.model)] });
  store.saveMaterial({ ...entry, uses: (entry.uses || 0) + 1 });
  return true;
}

/** Menu for one library entry (in 素材 → Vibe). */
export async function entryMenu(entry, { useInWorkbench } = {}) {
  const v = await choose(entry.name, [
    { value: 'use', label: '用在工作台', icon: 'ri-contrast-drop-2-line', hint: entryDesc(entry) },
    { value: 'rename', label: '改名', icon: 'ri-edit-line' },
    { value: 'export', label: '导出 .naiv4vibe 文件', icon: 'ri-download-2-line', hint: 'NovelAI 网页和其他工具都能导入' },
    { value: 'delete', label: '删除', icon: 'ri-delete-bin-line', hint: '工作台正在用的会一起移除' },
  ]);
  if (v === 'use') useInWorkbench?.(entry);
  else if (v === 'rename') {
    const name = await promptDialog('名称', entry.name);
    if (name?.trim()) await store.saveMaterial({ ...entry, name: name.trim() });
  } else if (v === 'export') exportVibe(entry);
  else if (v === 'delete') {
    if (!(await confirmDialog(`删除「${entry.name}」？`, { danger: true, ok: '删除' }))) return;
    const before = state.draft.vibes;
    const inUse = before.some((r) => r.vibe === entry.id);
    if (inUse) store.setDraft({ vibes: before.filter((r) => r.vibe !== entry.id) });
    await store.deleteMaterial(entry.id);
    toast(inUse ? '已删除，工作台里也去掉了' : '已删除', '', {
      action: '撤销',
      onAction: async () => {
        await store.saveMaterial(entry);
        if (inUse) store.setDraft({ vibes: before });
      },
    });
  }
}

export { variantInfo };
