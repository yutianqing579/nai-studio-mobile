// Inpainting without UI: choosing the region, building the infill request, and blending the result back.
// Follows NovelAI Prompt Studio's electron/inpaint.js (GPL-3.0), rewritten for canvas.
import { bytesToBase64 } from './native.js';
import { buildRequest, estimate, randomSeed, ApiError } from './nai.js';
import { INPAINT_MODELS, inpaintSize, inpaintRect } from './models.js';
import { copyTextChunks } from './png.js';

export const MAX_SOURCE_AREA = 16 * 1024 * 1024;

export function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  return c;
}
export const pngBytes = async (c) => {
  const b = await new Promise((resolve) => c.toBlob(resolve, 'image/png'));
  if (!b) throw new ApiError('图片太大，手机内存不够');
  return new Uint8Array(await b.arrayBuffer());
};

function releaseCanvas(c) {
  if (c) c.width = c.height = 0;
}

/** Bounding box of the painted area (in mask-canvas pixels), or null when nothing is painted. */
export function maskBounds(mask) {
  const { width, height } = mask;
  const data = mask.getContext('2d').getImageData(0, 0, width, height).data;
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (data[(y * width + x) * 4 + 3] > 127) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
  return x1 < 0 ? null : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/** The mask at 1/8 of the request size, as 0/255 per cell (NovelAI works on 8-pixel cells). */
function lowMask(mask, rect, k, size) {
  const w = Math.max(1, Math.floor(size.width / 8));
  const h = Math.max(1, Math.floor(size.height / 8));
  const c = makeCanvas(w, h);
  try {
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(mask, rect.x * k, rect.y * k, rect.width * k, rect.height * k, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    const low = new Uint8Array(w * h);
    let any = false;
    for (let i = 0; i < low.length; i++)
      if (data[i * 4 + 3] > 127) {
        low[i] = 255;
        any = true;
      }
    if (!any) throw new ApiError('先涂上要重画的地方');
    return { low, w, h };
  } finally {
    releaseCanvas(c);
  }
}

function requestMask(low, w, h, size) {
  const small = makeCanvas(w, h);
  let c;
  try {
    const img = new ImageData(w, h);
    for (let i = 0; i < low.length; i++) {
      img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = low[i];
      img.data[i * 4 + 3] = 255;
    }
    small.getContext('2d').putImageData(img, 0, 0);
    c = makeCanvas(size.width, size.height);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(small, 0, 0, size.width, size.height);
    return c;
  } catch (e) {
    releaseCanvas(c);
    throw e;
  } finally {
    releaseCanvas(small);
  }
}

/** Works out the region and request size for the painted mask. */
export function planInpaint(image, mask) {
  if (image.width * image.height > MAX_SOURCE_AREA) throw new ApiError('这张图太大，手机上不能局部重绘');
  const b = maskBounds(mask);
  if (!b) throw new ApiError('先涂上要重画的地方');
  const k = mask.width / image.width;
  const rect = inpaintRect({ x: b.x / k, y: b.y / k, width: b.width / k, height: b.height / k }, image);
  if (rect.width < 64 || rect.height < 64) throw new ApiError('图片太小，不能局部重绘');
  const size = inpaintSize(rect.width, rect.height);
  if (size.width > 2048 || size.height > 2048 || size.width * size.height > 1536 * 2048) throw new ApiError('重绘尺寸超过上限');
  return { rect, size, k };
}

/**
 * Builds the infill request.
 * source: ImageBitmap of the original; mask: canvas painted by the user (any resolution, same aspect).
 */
export async function buildInpaint(draft, helpers, { source, mask, strength = 1, dryRun = false, plan = null, transformCenter = null } = {}) {
  if (!Number.isFinite(strength) || strength < 0.01 || strength > 1) throw new ApiError('重绘强度无效');
  const image = { width: source.width, height: source.height };
  // plan: a region chosen by the caller (扩图) instead of the one around the painted mask
  const { rect, size, k } = plan || planInpaint(image, mask);
  const d = structuredClone(draft);
  d.base = null;
  d.vibes = [];
  d.precise = [];
  d.width = size.width;
  d.height = size.height;
  const built = await buildRequest(d, helpers, { dryRun, seed: dryRun ? 1 : randomSeed() });
  const request = built.request;
  request.model = INPAINT_MODELS[request.model];
  if (!request.model) throw new ApiError('这个模型不能局部重绘');
  request.action = 'infill';
  const p = request.parameters;
  p.image_format = 'png';
  p.add_original_image = false;
  if (strength !== 1) p.img2img = { strength, color_correct: true };
  // character positions are relative to the whole picture; move them into the repainted region
  for (const key of ['v4_prompt', 'v4_negative_prompt'])
    for (const ch of p[key]?.caption?.char_captions || [])
      ch.centers = ch.centers.map((c) =>
        transformCenter
          ? transformCenter(c, rect)
          : {
              x: Math.max(0, Math.min(1, (c.x * image.width - rect.x) / rect.width)),
              y: Math.max(0, Math.min(1, (c.y * image.height - rect.y) / rect.height)),
            },
      );
  if (!dryRun) {
    const crop = makeCanvas(size.width, size.height);
    let maskCanvas;
    try {
      const ctx = crop.getContext('2d');
      if (!request.model.startsWith('nai-diffusion-5-')) {
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, size.width, size.height);
      }
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(source, rect.x, rect.y, rect.width, rect.height, 0, 0, size.width, size.height);
      p.image = bytesToBase64(await pngBytes(crop));
      releaseCanvas(crop);
      const { low, w, h } = lowMask(mask, rect, k, size);
      maskCanvas = requestMask(low, w, h, size);
      p.mask = bytesToBase64(await pngBytes(maskCanvas));
    } finally {
      releaseCanvas(crop);
      releaseCanvas(maskCanvas);
    }
  }
  return { ...built, rect, size, k };
}

export function estimateInpaint(built, subscription) {
  return estimate(built.request, subscription, 1, 0);
}

// A box blur keeps exact zeros outside the feathered selection.
function blur(input, width, height, radius) {
  let data = input;
  for (const horizontal of [true, false]) {
    const output = new Float32Array(data.length);
    const length = horizontal ? width : height;
    const lines = horizontal ? height : width;
    const at = (line, i) => (horizontal ? line * width + i : i * width + line);
    for (let line = 0; line < lines; line++) {
      let sum = 0;
      for (let i = -radius; i <= radius; i++) sum += data[at(line, Math.max(0, Math.min(length - 1, i)))];
      for (let i = 0; i < length; i++) {
        output[at(line, i)] = sum / (2 * radius + 1);
        sum += data[at(line, Math.min(length - 1, i + radius + 1))] - data[at(line, Math.max(0, i - radius))];
      }
    }
    data = output;
  }
  return data;
}

/** Blends the generated patch into the original with a feathered edge. Returns PNG bytes. */
export async function compositeInpaint(source, generated, { rect, size, k }, mask) {
  let gen, patch, out;
  try {
    gen = await createImageBitmap(new Blob([generated], { type: 'image/png' }));
    const { low, w, h } = lowMask(mask, rect, k, size);
    // grow the selection by four cells so the seam sits outside what was painted
    const grown = new Uint8Array(low.length);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        let hit = 0;
        for (let dy = -4; dy <= 4 && !hit; dy++)
          for (let dx = -4; dx <= 4; dx++) {
            const xx = x + dx;
            const yy = y + dy;
            if (xx >= 0 && yy >= 0 && xx < w && yy < h && low[yy * w + xx]) {
              hit = 255;
              break;
            }
          }
        grown[y * w + x] = hit;
      }
    const W = size.width;
    const H = size.height;
    let weights = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      const sy = Math.min(h - 1, Math.floor((y * h) / H));
      for (let x = 0; x < W; x++) weights[y * W + x] = grown[sy * w + Math.min(w - 1, Math.floor((x * w) / W))];
    }
    weights = blur(blur(weights, W, H, 20), W, H, 20);
    patch = makeCanvas(W, H);
    const pctx = patch.getContext('2d');
    pctx.imageSmoothingQuality = 'high';
    pctx.drawImage(gen, 0, 0, W, H);
    const pd = pctx.getImageData(0, 0, W, H);
    for (let i = 0; i < weights.length; i++) pd.data[i * 4 + 3] = Math.round((pd.data[i * 4 + 3] * weights[i]) / 255);
    pctx.putImageData(pd, 0, 0);
    out = makeCanvas(source.width, source.height);
    const octx = out.getContext('2d');
    octx.drawImage(source, 0, 0);
    octx.imageSmoothingQuality = 'high';
    octx.drawImage(patch, rect.x, rect.y, rect.width, rect.height);
    releaseCanvas(patch);
    return copyTextChunks(generated, await pngBytes(out));
  } finally {
    gen?.close?.();
    releaseCanvas(patch);
    releaseCanvas(out);
  }
}
