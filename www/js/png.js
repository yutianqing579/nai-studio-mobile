// Reads NovelAI generation info stored in PNG text chunks.
import { unzlibSync, gunzipSync, strFromU8 } from '../lib/fflate.js';
import { stripAutomatic, normTag } from './prompt.js';
import { MODELS, DEFAULT_DRAFT, gridCellFromCenter, fitSize } from './models.js';

const SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function isPng(bytes) {
  return bytes && bytes.length > 8 && SIG.every((b, i) => bytes[i] === b);
}

export function readPng(bytes) {
  if (!isPng(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const latin = new TextDecoder('latin1');
  const utf8 = new TextDecoder('utf-8');
  const text = {};
  let width = 0;
  let height = 0;
  let p = 8;
  while (p + 8 <= bytes.length) {
    const len = view.getUint32(p);
    const type = latin.decode(bytes.subarray(p + 4, p + 8));
    const data = bytes.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(p + 8);
      height = view.getUint32(p + 12);
    } else if (type === 'tEXt') {
      const z = data.indexOf(0);
      if (z > 0) text[latin.decode(data.subarray(0, z))] = utf8.decode(data.subarray(z + 1));
    } else if (type === 'zTXt') {
      const z = data.indexOf(0);
      try {
        if (z > 0) text[latin.decode(data.subarray(0, z))] = utf8.decode(unzlibSync(data.subarray(z + 2)));
      } catch {}
    } else if (type === 'iTXt') {
      const z = data.indexOf(0);
      if (z > 0) {
        const key = latin.decode(data.subarray(0, z));
        const compressed = data[z + 1] === 1;
        let q = z + 3;
        const langEnd = data.indexOf(0, q);
        const transEnd = data.indexOf(0, langEnd + 1);
        q = transEnd + 1;
        try {
          const raw = data.subarray(q);
          text[key] = utf8.decode(compressed ? unzlibSync(raw) : raw);
        } catch {}
      }
    } else if (type === 'IEND') break;
    p += 12 + len;
  }
  let comment = null;
  try {
    comment = text.Comment ? JSON.parse(text.Comment) : null;
  } catch {}
  return { width, height, text, comment };
}

// ---------- metadata hidden in the alpha channel ----------
// NovelAI also writes a copy of the generation info into the lowest bit of every alpha value
// (column by column). It survives tools that strip PNG text chunks but keep the pixels.
const STEALTH_HEADER = 19; // 15 bytes of magic + 4 bytes of length (in bits)

async function readStealth(bytes) {
  let bmp, canvas;
  try {
    bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }), {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    });
    const { width, height } = bmp;
    const capacity = Math.floor((width * height) / 8);
    if (capacity < STEALTH_HEADER) return null;
    canvas = document.createElement('canvas');
    const read = (count) => {
      // bits run down each column, columns left to right
      const cols = Math.min(width, Math.ceil((count * 8) / height));
      // Allocate only the columns needed, starting with the 19-byte header.
      canvas.width = cols;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(bmp, 0, 0, cols, height, 0, 0, cols, height);
      const data = ctx.getImageData(0, 0, cols, height).data;
      const out = new Uint8Array(count);
      for (let i = 0; i < count * 8; i++) {
        const x = Math.floor(i / height);
        const y = i % height;
        out[i >> 3] = (out[i >> 3] << 1) | (data[(y * cols + x) * 4 + 3] & 1);
      }
      return out;
    };
    const header = read(STEALTH_HEADER);
    const magic = new TextDecoder('latin1').decode(header.subarray(0, 15));
    if (magic !== 'stealth_pngcomp' && magic !== 'stealth_pnginfo') return null;
    const bits = new DataView(header.buffer).getUint32(15);
    const length = bits / 8;
    if (bits % 8 || length <= 0 || length > capacity - STEALTH_HEADER || length > 16 * 1024 * 1024) return null;
    const payload = read(STEALTH_HEADER + length).subarray(STEALTH_HEADER);
    const json = new TextDecoder().decode(magic === 'stealth_pngcomp' ? gunzipSync(payload) : payload);
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  } finally {
    bmp?.close?.();
    if (canvas) canvas.width = canvas.height = 0;
  }
}

/** Like readPng, and falls back to the copy hidden in the alpha channel when the text chunks are gone. */
export async function readPngDeep(bytes) {
  const info = readPng(bytes);
  if (!info) return null;
  if (info.comment || info.text.Description) return info;
  if (bytes[25] !== 6 && bytes[25] !== 4) return info; // no alpha channel
  const hidden = await readStealth(bytes);
  if (!hidden) return info;
  for (const [k, v] of Object.entries(hidden)) if (typeof v === 'string') info.text[k] = v;
  try {
    info.comment = typeof hidden.Comment === 'string' ? JSON.parse(hidden.Comment) : hidden.Comment || null;
  } catch {}
  info.hidden = true;
  return info;
}

/** Copies the text chunks (generation info) of one PNG into another. */
export function copyTextChunks(from, to) {
  return insertChunks(to, extractTextChunks(from));
}

/** Maps the model named in PNG metadata to an API model id. */
export function modelFromSource(value) {
  const text = String(value || '').toLowerCase().replace(/-inpainting$/, '');
  if (MODELS[text]) return { model: text, medium: false };
  if (/medium|93f4bd30|70ab5786/.test(text)) return { model: 'nai-diffusion-5-full', medium: true };
  if (/657484a5|0adf9ab7/.test(text)) return { model: 'nai-diffusion-5-full', medium: false };
  if (/db276663/.test(text)) return { model: 'nai-diffusion-5-curated', medium: false };
  if (/37442fca|4f49ec75|ca4b7203|79f47848|f6302a9d/.test(text)) return { model: 'nai-diffusion-4-full', medium: false };
  if (/c02d4f98|5ab81c7c|b5a2a797/.test(text)) return { model: 'nai-diffusion-4-5-curated', medium: false };
  if (/7abffa2a|c1ccba86|770a9e12/.test(text)) return { model: 'nai-diffusion-4-curated-preview', medium: false };
  if (/4bde2a90|1229b44f|b9f340fd|f3d95188/.test(text)) return { model: 'nai-diffusion-4-5-full', medium: false };
  const version = /(?:diffusion\s*|\bv)(4\.5|4|5)\b/.exec(text)?.[1];
  if (!version) return null;
  const curated = /curated/.test(text);
  const model = `nai-diffusion-${version.replace('.', '-')}-${curated ? (version === '4' ? 'curated-preview' : 'curated') : 'full'}`;
  return MODELS[model] ? { model, medium: false } : null;
}

const HINT_NAMES = { 0: 'None', 1: 'Standard', 2: 'Heavy', 3: 'Light', 4: 'Human Focus', 5: 'Furry Focus' };

/** Turns PNG metadata into a workbench draft. Returns null when the image has no NovelAI info. */
export function metaToDraft(info) {
  const c = info?.comment;
  const t = info?.text || {};
  if (!c && !t.Description) return null;
  const raw = c || {};
  const found = modelFromSource(t.Source) || modelFromSource(raw.model) || { model: DEFAULT_DRAFT.model, medium: false };
  const model = found.model;
  const caps = MODELS[model];
  let prompt = raw.v4_prompt?.caption?.base_caption ?? raw.prompt ?? t.Description ?? '';
  let negative = raw.v4_negative_prompt?.caption?.base_caption ?? raw.uc ?? raw.negative_prompt ?? '';
  let quality = 'None';
  if (raw.tag_hint_qt !== undefined) quality = { 0: 'None', 1: 'Standard', 3: 'Light' }[raw.tag_hint_qt] || 'None';
  else if (raw.qualityToggle === true || raw.quality_toggle === true) quality = 'Standard';
  let uc = 'None';
  if (raw.tag_hint_uc_preset !== undefined) uc = HINT_NAMES[raw.tag_hint_uc_preset] || 'None';
  else if (Number.isInteger(raw.ucPreset)) uc = caps.ucPresets[raw.ucPreset] || 'None';
  if (uc === 'Standard') uc = 'None';
  ({ prompt, negative } = stripAutomatic(prompt, negative, model, quality, uc));
  const posChars = raw.v4_prompt?.caption?.char_captions || [];
  const negChars = raw.v4_negative_prompt?.caption?.char_captions || [];
  const characters = posChars.map((ch, i) => ({
    id: 'c' + i + Date.now().toString(36),
    name: `角色 ${i + 1}`,
    prompt: ch.char_caption || '',
    negative: negChars[i]?.char_caption || '',
    pos: gridCellFromCenter(ch.centers?.[0]),
    enabled: true,
  }));
  const size =
    raw.width && raw.height ? fitSize(raw.width, raw.height) : info.width && info.height ? fitSize(info.width, info.height) : null;
  const draft = {
    ...structuredClone(DEFAULT_DRAFT),
    model,
    effort: caps.effort ? (found.medium ? 'Medium' : 'High') : null,
    prompt,
    negative: found.medium ? '' : negative,
    characters,
    aiPositions: !(raw.v4_prompt?.use_coords ?? false),
    steps: Number.isFinite(raw.steps) ? raw.steps : caps.defaults.steps,
    scale: Number.isFinite(raw.scale) ? raw.scale : caps.defaults.scale,
    rescale: Number.isFinite(raw.cfg_rescale) ? raw.cfg_rescale : 0,
    sampler: raw.sampler && raw.sampler !== 'ddim' ? raw.sampler : 'k_euler_ancestral',
    noise: raw.noise_schedule && raw.noise_schedule !== 'native' ? raw.noise_schedule : 'karras',
    quality,
    uc: caps.ucPresets.includes(uc) ? uc : 'None',
    seed: Number.isFinite(raw.seed) ? raw.seed : null,
    seedLocked: false,
    ...(size || {}),
  };
  if (!caps.qualities.includes(draft.quality)) draft.quality = 'Standard';
  return draft;
}

export function summaryFromMeta(info) {
  const c = info?.comment || {};
  const found = modelFromSource(info?.text?.Source) || modelFromSource(c.model);
  return {
    model: found?.model || '',
    medium: !!found?.medium,
    seed: c.seed,
    steps: c.steps,
    scale: c.scale,
    sampler: c.sampler,
    prompt: c.v4_prompt?.caption?.base_caption ?? c.prompt ?? info?.text?.Description ?? '',
    negative: c.v4_negative_prompt?.caption?.base_caption ?? c.uc ?? '',
    characters: (c.v4_prompt?.caption?.char_captions || []).map((x) => x.char_caption || ''),
  };
}

export function searchTagsFromText(...texts) {
  const set = new Set();
  for (const text of texts)
    for (const part of String(text || '').split(/[,，\n|]/)) {
      const t = normTag(part.replace(/-?\d*\.?\d+::|::/g, '').replace(/[{}[\]]/g, ''));
      if (t) set.add(t);
    }
  return [...set];
}

export { strFromU8 };

// ---------- keeping generation info apart from the pixels ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** The text chunks (tEXt / zTXt / iTXt) of a PNG, concatenated as raw chunk bytes. */
export function extractTextChunks(png) {
  if (!isPng(png)) return new Uint8Array(0);
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const parts = [];
  let size = 0;
  for (let p = 8; p + 12 <= png.length; ) {
    const len = view.getUint32(p);
    if (p + len + 12 > png.length) break;
    const type = String.fromCharCode(png[p + 4], png[p + 5], png[p + 6], png[p + 7]);
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      parts.push(png.subarray(p, p + len + 12));
      size += len + 12;
    }
    if (type === 'IEND') break;
    p += len + 12;
  }
  const out = new Uint8Array(size);
  let q = 0;
  for (const c of parts) {
    out.set(c, q);
    q += c.length;
  }
  return out;
}

/** tEXt chunks for key/value pairs (UTF-8 values, as NovelAI writes them). */
export function textChunks(entries) {
  const enc = new TextEncoder();
  const parts = Object.entries(entries || {})
    .filter(([k, v]) => k && typeof v === 'string' && /^[\x20-\x7e]{1,79}$/.test(k))
    .map(([k, v]) => {
      const key = enc.encode(k);
      const val = enc.encode(v);
      const data = new Uint8Array(key.length + 1 + val.length);
      data.set(key);
      data.set(val, key.length + 1);
      return chunk('tEXt', data);
    });
  const out = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
  let q = 0;
  for (const c of parts) {
    out.set(c, q);
    q += c.length;
  }
  return out;
}

/** Inserts raw chunk bytes right after IHDR, where NovelAI puts its text chunks (before the image data). */
export function insertChunks(png, chunks) {
  if (!isPng(png) || !chunks?.length) return png;
  const at = 8 + 12 + new DataView(png.buffer, png.byteOffset, png.byteLength).getUint32(8); // end of IHDR
  const out = new Uint8Array(png.length + chunks.length);
  out.set(png.subarray(0, at));
  out.set(chunks, at);
  out.set(png.subarray(at), at + chunks.length);
  return out;
}

// ---------- other picture formats ----------
export const isPngBytes = (b) => b?.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
export const isWebpBytes = (b) =>
  b?.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;

/**
 * Any picture (PNG, WebP, JPEG…) as PNG bytes. Other formats are redrawn with their alpha channel left
 * exactly as it was, so the generation info NovelAI hides in a WebP's alpha can still be read.
 */
export async function toPngBytes(bytes) {
  if (isPngBytes(bytes)) return bytes;
  let bmp, c;
  try {
    bmp = await createImageBitmap(new Blob([bytes]), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    c = document.createElement('canvas');
    c.width = bmp.width;
    c.height = bmp.height;
    c.getContext('2d').drawImage(bmp, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    if (!blob) throw new Error('图片太大，手机内存不够');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    bmp?.close?.();
    if (c) c.width = c.height = 0;
  }
}
