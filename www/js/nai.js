// NovelAI API: building requests, sending them, reading results, estimating Anlas.
// Request shape follows NovelAI Prompt Studio's generation.js / parameterRequest.js.
import { request, bytesToBase64 } from './native.js';
import { unzipSync } from '../lib/fflate.js';
import { isPng } from './png.js';
import { MODELS, MEDIUM_FIXED, HINTS, INPAINT_MODELS, gridCenter, fitSize, preciseWire } from './models.js';
import { expandAutomatic, resolveRandom } from './prompt.js';

export const OFFICIAL = 'https://image.novelai.net';
export const API = 'https://api.novelai.net';

export class ApiError extends Error {
  constructor(message, status = 0, fatal = false) {
    super(message);
    this.status = status;
    this.fatal = fatal;
  }
}

export function relayEndpoints(value) {
  const input = String(value || '').trim();
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new ApiError('中转站地址无效，要以 https:// 开头');
  }
  if (input.includes('?') || input.includes('#') || !(url.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(url.hostname)))
    throw new ApiError('中转站地址无效，要以 https:// 开头，不能带 ? 或 #');
  const path = url.pathname.replace(/\/+$/, '');
  const endpoint = path.endsWith('/ai/generate-image-stream')
    ? '/ai/generate-image-stream'
    : path.endsWith('/ai/generate-image')
      ? '/ai/generate-image'
      : '';
  const prefix = endpoint ? path.slice(0, -endpoint.length) : path.replace(/\/v1$/, '').replace(/\/+$/, '');
  const base = url.origin + prefix;
  return {
    generate: endpoint ? url.origin + path : base + '/ai/generate-image-stream',
    stream: endpoint !== '/ai/generate-image',
    upscale: base + '/ai/upscale',
    encodeVibe: base + '/ai/encode-vibe',
    director: base + '/ai/augment-image',
  };
}

function endpoints(settings) {
  if (settings.connection === 'relay') return { relay: true, ...relayEndpoints(settings.relayUrl) };
  return {
    relay: false,
    generate: OFFICIAL + '/ai/generate-image-stream',
    stream: true,
    upscale: OFFICIAL + '/ai/upscale',
    encodeVibe: OFFICIAL + '/ai/encode-vibe',
    director: OFFICIAL + '/ai/augment-image',
  };
}

function secret(settings) {
  const s = settings.connection === 'relay' ? settings.relayKey : settings.token;
  if (!s || !s.trim()) throw new ApiError(settings.connection === 'relay' ? '还没有填中转站 Key' : '还没有填 NovelAI 持久令牌，请到「设置」里填写', 401, true);
  return s.trim();
}

function errorText(status, reason, relay) {
  const src = relay ? '中转站' : 'NovelAI';
  if (status === 401) return relay ? `中转站拒绝了 Key${reason ? '：' + reason : ''}` : '持久令牌无效，请在设置里更换';
  if (status === 402) return relay ? `中转站返回 402（通常是余额不足）${reason ? '：' + reason : ''}` : 'Anlas 不足';
  if (status === 429) return '请求太频繁或并发超限，请稍后再试';
  if (status >= 500) return `${src} ${status === 503 ? '服务繁忙' : status === 502 || status === 504 ? '暂时无法访问' : '服务器出错'}（HTTP ${status}）${reason ? '：' + reason : ''}`;
  if (status >= 400) return `${src} 拒绝了这次请求${reason ? '：' + reason : ''}（HTTP ${status}）`;
  return `无法连接到 ${src}，请检查网络`;
}

function reasonOf(body, key) {
  try {
    const j = JSON.parse(new TextDecoder().decode(body));
    const v = j?.message ?? j?.error?.message ?? j?.error ?? j?.detail;
    if (typeof v !== 'string') return '';
    return v.split(key).join('[redacted]').replace(/Bearer\s+\S+/gi, '[redacted]').slice(0, 300);
  } catch {
    return '';
  }
}

async function send(settings, url, body, { timeout = 180000, signal, accept } = {}) {
  const key = secret(settings);
  const ep = endpoints(settings);
  let res;
  try {
    res = await request({
      method: body ? 'POST' : 'GET',
      url,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(accept ? { Accept: accept } : {}),
      },
      body: body ? JSON.stringify(body) : null,
      timeout,
      signal,
    });
  } catch (e) {
    if (e.aborted) throw new ApiError('已取消', 0);
    throw new ApiError(`无法连接到 ${ep.relay ? '中转站' : 'NovelAI'}，请检查网络或代理（${e.message}）`, 0);
  }
  if (res.status < 200 || res.status >= 300) {
    const reason = reasonOf(res.body, key);
    throw new ApiError(errorText(res.status, reason, ep.relay), res.status, [401, 402, 403].includes(res.status));
  }
  return res;
}

// ---------- response parsing ----------

function findPng(entries) {
  const names = Object.keys(entries).filter((n) => /\.png$/i.test(n)).sort();
  return names.map((n) => entries[n]);
}

/** Minimal MessagePack decoder for framed stream responses. */
function msgpackDecode(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const td = new TextDecoder();
  let p = 0;
  const str = (n) => {
    const s = td.decode(bytes.subarray(p, p + n));
    p += n;
    return s;
  };
  const bin = (n) => {
    const b = bytes.subarray(p, p + n);
    p += n;
    return b;
  };
  const arr = (n) => {
    const a = [];
    for (let i = 0; i < n; i++) a.push(read());
    return a;
  };
  const map = (n) => {
    const o = {};
    for (let i = 0; i < n; i++) {
      const k = read();
      o[k] = read();
    }
    return o;
  };
  function read() {
    const t = bytes[p++];
    if (t <= 0x7f) return t;
    if (t >= 0x80 && t <= 0x8f) return map(t & 0xf);
    if (t >= 0x90 && t <= 0x9f) return arr(t & 0xf);
    if (t >= 0xa0 && t <= 0xbf) return str(t & 0x1f);
    if (t >= 0xe0) return t - 256;
    switch (t) {
      case 0xc0: return null;
      case 0xc2: return false;
      case 0xc3: return true;
      case 0xc4: { const n = bytes[p]; p += 1; return bin(n); }
      case 0xc5: { const n = view.getUint16(p); p += 2; return bin(n); }
      case 0xc6: { const n = view.getUint32(p); p += 4; return bin(n); }
      case 0xca: { const v = view.getFloat32(p); p += 4; return v; }
      case 0xcb: { const v = view.getFloat64(p); p += 8; return v; }
      case 0xcc: return bytes[p++];
      case 0xcd: { const v = view.getUint16(p); p += 2; return v; }
      case 0xce: { const v = view.getUint32(p); p += 4; return v; }
      case 0xcf: { const v = Number(view.getBigUint64(p)); p += 8; return v; }
      case 0xd0: { const v = view.getInt8(p); p += 1; return v; }
      case 0xd1: { const v = view.getInt16(p); p += 2; return v; }
      case 0xd2: { const v = view.getInt32(p); p += 4; return v; }
      case 0xd3: { const v = Number(view.getBigInt64(p)); p += 8; return v; }
      case 0xd9: { const n = bytes[p]; p += 1; return str(n); }
      case 0xda: { const n = view.getUint16(p); p += 2; return str(n); }
      case 0xdb: { const n = view.getUint32(p); p += 4; return str(n); }
      case 0xdc: { const n = view.getUint16(p); p += 2; return arr(n); }
      case 0xdd: { const n = view.getUint32(p); p += 4; return arr(n); }
      case 0xde: { const n = view.getUint16(p); p += 2; return map(n); }
      case 0xdf: { const n = view.getUint32(p); p += 4; return map(n); }
      default: throw new Error('msgpack');
    }
  }
  return read();
}

function b64Bytes(v) {
  if (v instanceof Uint8Array) return v;
  const bin = atob(v);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Accepts ZIP, PNG, SSE or framed MessagePack bodies. Returns an array of PNG Uint8Arrays. */
export function extractImages(res, relay = false) {
  const b = res.body;
  if (isPng(b)) return [b];
  if (b[0] === 0x50 && b[1] === 0x4b) {
    let entries;
    try {
      entries = unzipSync(b);
    } catch {
      throw new ApiError('生成结果不是有效的 ZIP');
    }
    const pngs = findPng(entries);
    if (!pngs.length) throw new ApiError('生成结果里没有图片');
    return pngs;
  }
  const head = new TextDecoder().decode(b.subarray(0, 16));
  if ((res.contentType || '').includes('event-stream') || /^(data:|event:|:)/.test(head)) {
    const decoder = new TextDecoder();
    let final = null;
    const frame = (start, end) => {
      const text = decoder.decode(b.subarray(start, end));
      const parts = [];
      let event;
      for (let p = 0; p < text.length; ) {
        let q = text.indexOf('\n', p);
        if (q < 0) q = text.length;
        const line = text.slice(p, q > p && text[q - 1] === '\r' ? q - 1 : q);
        if (line.startsWith('data:')) parts.push(line.slice(5).trimStart());
        else if (event === undefined && line.startsWith('event:')) event = line.slice(6).trim();
        p = q + 1;
      }
      const data = parts.length === 1 ? parts[0] : parts.join('\n');
      if (!data || data === '[DONE]') return;
      let value;
      try {
        value = JSON.parse(data);
      } catch {
        return;
      }
      const type = value.event_type || event;
      if (type === 'error') throw new ApiError(errorText(Number(value.status || value.status_code) || 500, value.message || '', relay), Number(value.status) || 500);
      if (type === 'final' && value.image) final = value.image;
    };
    // Scan byte boundaries: intermediate frames never require a full-response string or array.
    let start = 0;
    let lineStart = 0;
    for (let p = 0; p < b.length; p++) {
      if (b[p] !== 10) continue;
      const end = p > lineStart && b[p - 1] === 13 ? p - 1 : p;
      if (end === lineStart) {
        frame(start, lineStart);
        start = p + 1;
      }
      lineStart = p + 1;
    }
    if (start < b.length) frame(start, b.length);
    if (!final) throw new ApiError('生成结果里没有图片');
    final = b64Bytes(final);
    return isPng(final) ? [final] : extractImages({ body: final, contentType: '' }, relay);
  }
  if (b.length > 5 && ((b[4] >= 0x80 && b[4] <= 0x8f) || b[4] === 0xde || b[4] === 0xdf)) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let p = 0;
    let final = null;
    while (p + 4 <= b.length) {
      const size = view.getUint32(p);
      p += 4;
      if (!size || p + size > b.length) break;
      const value = msgpackDecode(b.subarray(p, p + size));
      p += size;
      if (value?.event_type === 'error') throw new ApiError(errorText(Number(value.status) || 500, value.message || '', relay), Number(value.status) || 500);
      if (value?.event_type === 'final' && value.image) final = b64Bytes(value.image);
    }
    if (final) return isPng(final) ? [final] : extractImages({ body: final, contentType: '' }, relay);
  }
  const reason = reasonOf(b, '');
  throw new ApiError(reason ? `服务没有返回图片：${reason}` : `返回的内容无法识别（${res.contentType || '无类型'}）`);
}

// ---------- image preparation (canvas) ----------

async function loadBitmap(blobOrBytes) {
  const blob = blobOrBytes instanceof Blob ? blobOrBytes : new Blob([blobOrBytes]);
  return createImageBitmap(blob);
}

function releaseCanvas(c) {
  if (c) c.width = c.height = 0;
}

async function canvasPng(canvas) {
  try {
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new ApiError('图片太大，手机内存不够');
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    releaseCanvas(canvas);
  }
}

/** Resizes to exactly width×height (fill). Flattens onto white for non-V5 models. */
export async function prepareBaseImage(blob, width, height, model) {
  let bmp, c;
  try {
    bmp = await loadBitmap(blob);
    c = new OffscreenCanvasOr(width, height);
    const ctx = c.getContext('2d');
    if (!model.startsWith('nai-diffusion-5-')) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
    }
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, width, height);
    return bytesToBase64(await canvasPng(c));
  } finally {
    bmp?.close?.();
    releaseCanvas(c);
  }
}

export async function referenceImage(blob) {
  let bmp, c;
  try {
    bmp = await loadBitmap(blob);
    c = new OffscreenCanvasOr(bmp.width, bmp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.drawImage(bmp, 0, 0);
    return bytesToBase64(await canvasPng(c));
  } finally {
    bmp?.close?.();
    releaseCanvas(c);
  }
}

// Official V5 reference buckets in ascending aspect ratio, mirrored around the square
// (from NovelAI Prompt Studio's vibeLibrary.js).
const PORTRAIT_WIDTHS = [
  256, 256, 256, 256, 256, 256, 256, 256, 256, 256, 256, 256, 256, 320, 320, 320, 320, 320, 320, 320, 320, 320, 384, 384,
  384, 384, 384, 384, 448, 448, 448, 448, 512, 512, 512, 512, 576, 576, 576, 640, 640, 704, 704, 768, 768, 832, 896, 960,
];
const PORTRAIT_BUCKETS = PORTRAIT_WIDTHS.map((w, i) => [w, 4096 - i * 64]);
export const V5_BUCKETS = [...PORTRAIT_BUCKETS, [1024, 1024], ...[...PORTRAIT_BUCKETS].reverse().map(([w, h]) => [h, w])];

export function v5Bucket(width, height) {
  const ratio = Math.log(width / height);
  const dist = ([w, h]) => Math.abs(ratio - Math.log(w / h));
  return V5_BUCKETS.reduce((best, b) => (dist(b) < dist(best) ? b : best));
}

export async function preciseImage(blob, model = '') {
  let bmp, c;
  try {
    bmp = await loadBitmap(blob);
    if (model.startsWith('nai-diffusion-5-')) {
      // V5: the nearest-ratio bucket, scaled to cover and centre-cropped; transparency is kept
      const [w, h] = v5Bucket(bmp.width, bmp.height);
      c = new OffscreenCanvasOr(w, h);
      const ctx = c.getContext('2d');
      const s = Math.max(w / bmp.width, h / bmp.height);
      const dw = Math.max(w, Math.round(bmp.width * s));
      const dh = Math.max(h, Math.round(bmp.height * s));
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bmp, Math.floor((w - dw) / 2), Math.floor((h - dh) / 2), dw, dh);
      return bytesToBase64(await canvasPng(c));
    }
    const ratio = bmp.width / bmp.height;
    const [w, h] = [
      [1024, 1536],
      [1536, 1024],
      [1472, 1472],
    ].sort((a, b) => Math.abs(a[0] / a[1] - ratio) - Math.abs(b[0] / b[1] - ratio))[0];
    c = new OffscreenCanvasOr(w, h);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    const s = Math.min(w / bmp.width, h / bmp.height);
    const dw = bmp.width * s;
    const dh = bmp.height * s;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, (w - dw) / 2, (h - dh) / 2, dw, dh);
    return bytesToBase64(await canvasPng(c));
  } finally {
    bmp?.close?.();
    releaseCanvas(c);
  }
}

export function directorSize(width, height) {
  let scale = Math.min(1, Math.sqrt(3143728 / (width * height)));
  width = Math.floor(width * scale);
  height = Math.floor(height * scale);
  if (width * height < 1011712) {
    scale = Math.sqrt(1048576 / (width * height));
    width = Math.floor(width * scale);
    height = Math.floor(height * scale);
  }
  return { width, height };
}

function OffscreenCanvasOr(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}

export async function makeThumb(blob, max = 384) {
  let bmp, c;
  try {
    bmp = await loadBitmap(blob);
    const { width, height } = bmp;
    const s = Math.min(1, max / Math.max(width, height));
    c = OffscreenCanvasOr(Math.max(1, Math.round(width * s)), Math.max(1, Math.round(height * s)));
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bmp, 0, 0, c.width, c.height);
    const out = await new Promise((resolve) => c.toBlob(resolve, 'image/webp', 0.78));
    const thumb = out?.type === 'image/webp' ? out : await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
    return { thumb, width, height };
  } finally {
    bmp?.close?.();
    releaseCanvas(c);
  }
}

// ---------- requests ----------

export function randomSeed() {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}

/**
 * Builds the generate-image request for one image.
 * helpers: { pools, baseImage(draft) -> b64, vibeEncoding(ref, model, signal) -> b64|null (null = needs encoding), preciseImage(ref) -> b64 }
 */
export async function buildRequest(draft, helpers, { seed, dryRun = false, signal } = {}) {
  const caps = MODELS[draft.model];
  if (!caps) throw new ApiError('这个模型暂不支持生成');
  const medium = caps.effort && draft.effort === 'Medium';
  const model = draft.model + (medium ? '-medium' : '');
  const v5 = draft.model.startsWith('nai-diffusion-5-');
  const chars = (draft.characters || []).filter((c) => c.enabled !== false);
  if (chars.length > caps.maxCharacters) throw new ApiError(`这个模型最多 ${caps.maxCharacters} 个角色`);
  const pc = caps.precise;
  const precise = pc ? (draft.precise || []).filter((r) => preciseWire(r, pc)) : [];
  if (medium && precise.length) throw new ApiError('有精确参考时只能用 High，请在模型里切换');
  if (draft.vibes?.length && precise.length) throw new ApiError('Vibe 与精确参考不能同时使用');
  const picks = [];
  const resolve = (text, scope) => {
    if (dryRun) return text.replace(/__([^_*~\n]+?)(?:\*[^_]*)?__/g, '$1');
    const r = resolveRandom(text, helpers.pools || []);
    for (const p of r.picks) picks.push({ ...p, scope });
    return r.text;
  };
  if (/__[^_*~\n]+?(?:\*[^_]*)?__/.test(draft.negative || '') || chars.some((c) => /__[^_*~\n]+?__/.test(c.negative || '')))
    throw new ApiError('负面提示词里不能用随机块');
  let prompt = resolve(draft.prompt || '', 'base');
  let negative = medium ? '' : draft.negative || '';
  const quality = draft.quality;
  const uc = medium ? MEDIUM_FIXED.uc : draft.uc;
  ({ prompt, negative } = expandAutomatic(prompt, negative, model, quality, uc));
  const size = fitSize(draft.width, draft.height);
  const steps = medium ? MEDIUM_FIXED.steps : draft.steps;
  const sampler = medium ? MEDIUM_FIXED.sampler : draft.sampler;
  const noise = v5 ? 'karras' : draft.noise || 'karras';
  const theSeed = seed ?? (draft.seedLocked && Number.isFinite(draft.seed) ? draft.seed : randomSeed());
  const charCaptions = chars.map((c, i) => ({
    char_caption: resolve(c.prompt || '', `character:${i}`),
    centers: [gridCenter(c.pos || 'C3')],
  }));
  const charNegatives = chars.map((c) => ({
    char_caption: medium ? '' : c.negative || '',
    centers: [gridCenter(c.pos || 'C3')],
  }));
  const parameters = {
    params_version: 4,
    width: size.width,
    height: size.height,
    scale: draft.scale,
    sampler,
    steps,
    n_samples: 1,
    seed: theSeed,
    noise_schedule: noise,
    dynamic_thresholding: false,
    tag_hint_qt: HINTS[quality] ?? 0,
    tag_hint_uc_preset: HINTS[uc] ?? 0,
    prompt,
    negative_prompt: negative,
    v4_prompt: {
      caption: { base_caption: prompt, char_captions: charCaptions },
      use_coords: chars.length ? !draft.aiPositions : false,
      use_order: true,
    },
    v4_negative_prompt: {
      caption: { base_caption: negative, char_captions: charNegatives },
      legacy_uc: draft.model.startsWith('nai-diffusion-4-') && !draft.model.startsWith('nai-diffusion-4-5-'),
    },
  };
  if (!medium) parameters.cfg_rescale = draft.rescale ?? 0;
  if (sampler === 'k_euler_ancestral') {
    parameters.deliberate_euler_ancestral_bug = false;
    parameters.prefer_brownian = true;
  }
  let action = 'generate';
  if (draft.base && caps.img2img) {
    action = 'img2img';
    if (!dryRun) parameters.image = await helpers.baseImage(draft.base, size.width, size.height, model);
    parameters.strength = draft.base.strength;
    parameters.noise = draft.base.noise;
    parameters.extra_noise_seed = Math.max(0, theSeed - 1);
    parameters.color_correct = false;
  }
  let pendingEncodes = 0;
  if (draft.vibes?.length && caps.vibe) {
    parameters.reference_image_multiple = [];
    parameters.reference_strength_multiple = [];
    parameters.reference_information_extracted_multiple = [];
    for (const ref of draft.vibes) {
      const enc = dryRun ? await helpers.vibeCached(ref, draft.model) : await helpers.vibeEncoding(ref, draft.model, signal);
      if (!enc) pendingEncodes++;
      parameters.reference_image_multiple.push(enc || 'pending');
      parameters.reference_strength_multiple.push(ref.strength ?? 0.6);
      parameters.reference_information_extracted_multiple.push(ref.info ?? 1);
    }
  }
  if (precise.length) {
    parameters.director_reference_images = dryRun
      ? precise.map(() => 'pending')
      : await Promise.all(precise.map((r) => helpers.preciseImage(r, draft.model)));
    parameters.director_reference_descriptions = precise.map((r) => ({
      caption: { base_caption: preciseWire(r, pc), char_captions: [] },
      legacy_uc: false,
    }));
    parameters.director_reference_strength_values = precise.map((r) => Math.min(pc.strengthMax, Math.max(0, r.strength ?? 1)));
    parameters.director_reference_secondary_strength_values = precise.map((r) => (pc.fidelity ? 1 - (r.fidelity ?? 1) : 0));
    parameters.director_reference_information_extracted = precise.map(() => 1);
  }
  return { request: { input: prompt, model, action, parameters }, picks, pendingEncodes, seed: theSeed };
}

export function estimate(req, subscription, count = 1, pendingEncodes = 0) {
  const p = req.parameters;
  const v5 = req.model.startsWith('nai-diffusion-5-');
  // Opus covers the base price only; precise references are always charged (5 Anlas each)
  const free =
    subscription?.active === true &&
    subscription.tier >= 3 &&
    p.width * p.height <= 1048576 &&
    p.steps <= 28;
  const base = Math.ceil(
    2.951823174884865e-6 * p.width * p.height +
      5.753298233447344e-7 * p.width * p.height * p.steps * (/-medium(?:-inpainting)?$/.test(req.model) ? 1 / 1.06521739 : 1),
  );
  const basePrice = free ? 0 : Math.max(2, Math.ceil(base * (v5 ? 1.5 : 1) * (req.action === 'img2img' ? p.strength : req.action === 'infill' ? (p.img2img?.strength ?? 1) : 1)));
  const vibeExtra = 2 * Math.max(0, (p.reference_image_multiple?.length || 0) - 4);
  const precise = 5 * (p.director_reference_images?.length || 0);
  const perImage = basePrice + vibeExtra + precise;
  const anlas = perImage * count + pendingEncodes * 2;
  return { anlas, perImage, free: anlas === 0, baseFree: free, precise, known: !!subscription };
}

export async function generate(settings, req, { signal } = {}) {
  const ep = endpoints(settings);
  const parameters = { ...req.parameters };
  if (ep.stream) parameters.stream = 'sse';
  let model = req.model;
  // TaleAPI expects the base model name for infill and switches to the inpainting model itself
  if (ep.relay && req.action === 'infill' && /(^|\.)taleapi\./.test(new URL(settings.relayUrl).hostname)) {
    const base = model.replace(/-inpainting$/, '');
    model = MODELS[base] ? base : (Object.keys(INPAINT_MODELS).find((k) => INPAINT_MODELS[k] === req.model) ?? model);
  }
  const res = await send(settings, ep.generate, { ...req, model, parameters }, { signal, timeout: 240000 });
  return extractImages(res, ep.relay)[0];
}

/**
 * A base64 string as it would be stored, or null when it is not well-formed base64. Only line breaks are
 * allowed inside (wrapped base64); a space means it is words, e.g. "Service temporarily unavailable…".
 */
function base64Of(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim().replace(/\r?\n/g, '');
  return s.length >= 64 && s.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(s) ? s : null;
}

/** Base64 in a JSON reply: the first well-formed one of the fields relays use. */
function base64InJson(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return undefined; // not JSON at all
  }
  for (const v of [j?.encoding, j?.vibe, j?.data?.encoding, j?.data, j?.result]) {
    const b = base64Of(v);
    if (b) return b;
  }
  return null;
}

/**
 * The encoding in an encode-vibe reply, or null when the reply is not one (so nothing bad is ever cached).
 * NovelAI sends raw bytes (application/octet-stream); some relays send base64 in JSON or as plain text.
 */
export function vibeEncodingOf(body, contentType = '') {
  if (!body?.length) return null;
  const type = String(contentType).toLowerCase();
  const text = () => new TextDecoder().decode(body).replace(/^﻿/, '').trim();
  if (type.includes('json')) return base64InJson(text()) || null;
  if (type.startsWith('text/') || type.includes('html') || type.includes('xml')) return type.startsWith('text/plain') ? base64Of(text()) : null;
  if (!type.includes('octet-stream')) {
    // no usable type: look at how it starts, after any BOM and leading blanks
    let i = body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf ? 3 : 0;
    while (i < body.length && [9, 10, 13, 32].includes(body[i])) i++;
    const head = new TextDecoder().decode(body.subarray(i, i + 256));
    if (/^<(?:!doctype|html|head|body|!--|\?xml)/i.test(head)) return null;
    if (/^\{\s*"/.test(head)) {
      // looks like JSON: read it as JSON, and a cut-off or unusable one is refused rather than taken as bytes
      return base64InJson(text()) || null;
    }
    if (/^[{[]/.test(head)) {
      // parses as JSON → judged as JSON (an error list is refused); does not parse → raw bytes that start with { or [
      const b = base64InJson(text());
      if (b !== undefined) return b;
    }
  }
  return bytesToBase64(body);
}

export async function encodeVibe(settings, imageB64, model, information, { signal } = {}) {
  const ep = endpoints(settings);
  let res;
  try {
    res = await send(settings, ep.encodeVibe, { image: imageB64, information_extracted: information, model }, { signal });
  } catch (e) {
    if (ep.relay && [404, 405, 501].includes(e.status))
      throw new ApiError(`当前中转站地址无法完成 Vibe 编码（HTTP ${e.status}）。请核对中转站地址，或导入已有的 .naiv4vibe 文件`, e.status);
    throw e;
  }
  const encoding = vibeEncodingOf(res.body, res.contentType);
  if (!encoding) throw new ApiError(ep.relay ? '中转站返回的不是 Vibe 编码，可能不支持这个功能' : 'Vibe 编码响应为空');
  return encoding;
}

export async function director(settings, tool, imageBlob, { prompt, emotion, defry = 0 } = {}) {
  const ep = endpoints(settings);
  if (ep.relay) throw new ApiError('中转站不支持导演工具');
  const bmp = await createImageBitmap(imageBlob);
  const size = directorSize(bmp.width, bmp.height);
  const c = OffscreenCanvasOr(size.width, size.height);
  c.getContext('2d').drawImage(bmp, 0, 0, size.width, size.height);
  const image = bytesToBase64(await canvasPng(c));
  const body = { req_type: tool, ...size, image, use_new_shared_trial: true };
  if (tool === 'colorize' || tool === 'emotion') {
    body.prompt = tool === 'emotion' ? `${emotion};;${prompt || ''}` : prompt || '';
    body.defry = defry;
  }
  const res = await send(settings, ep.director, body, { timeout: 240000 });
  return extractImages(res, false);
}

export function estimateDirector(tool, width, height, subscription) {
  const size = directorSize(width, height);
  const area = size.width * size.height;
  const base = Math.max(2, Math.ceil(2.951823174884865e-6 * area + 5.753298233447344e-7 * area * 28));
  const expensive = ['bg-removal', 'declutter'].includes(tool);
  const free = !expensive && subscription?.active === true && subscription.tier >= 3 && area <= 1048576;
  return { anlas: expensive ? 3 * base + 5 : free ? 0 : base, size };
}

export async function upscale(settings, imageBlob) {
  const ep = endpoints(settings);
  const image = bytesToBase64(new Uint8Array(await imageBlob.arrayBuffer()));
  const res = await send(settings, ep.upscale, { image, model: 'nai-diffusion-5-curated', declared_blur_sigma: 0 }, { timeout: 240000 });
  return extractImages(res, ep.relay)[0];
}

export async function subscription(settings) {
  if (settings.connection === 'relay') return null;
  let res;
  try {
    res = await send(settings, API + '/user/subscription', null, { timeout: 30000 });
  } catch (e) {
    if (e.status === 404 || e.status === 0) res = await send(settings, OFFICIAL + '/user/subscription', null, { timeout: 30000 });
    else throw e;
  }
  const data = JSON.parse(new TextDecoder().decode(res.body));
  const steps = data.trainingStepsLeft || {};
  return {
    tier: data.tier ?? 0,
    active: data.active === true,
    anlas: (steps.fixedTrainingStepsLeft || 0) + (steps.purchasedTrainingSteps || 0),
    expiresAt: data.expiresAt || null,
    checkedAt: Date.now(),
  };
}

export const TIER_NAMES = { 0: '未订阅', 1: 'Tablet', 2: 'Scroll', 3: 'Opus' };
