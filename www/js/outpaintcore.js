// 扩图 (outpainting) without UI: grow the canvas, let the infill model draw the new strips, blend the seams.
// Follows NovelAI Prompt Studio's src/shared/outpaint.ts and electron/outpaint.js (GPL-3.0), rewritten for canvas.
import { ApiError } from './nai.js';
import { inpaintSize } from './models.js';
import { buildInpaint, makeCanvas, pngBytes, MAX_SOURCE_AREA } from './inpaintcore.js';
import { copyTextChunks } from './png.js';

export const STEP = 64;
export const LIMIT = 4096;
export const EDGES = ['left', 'right', 'top', 'bottom'];
export const EMPTY = { left: 0, right: 0, top: 0, bottom: 0 };
const OVERLAP = 8; // the mask reaches this far into the old picture so the seam is redrawn

function releaseCanvas(c) {
  if (c) c.width = c.height = 0;
}

/** How far one direction can grow in total: at most double the picture and at most 4096. */
export const room = (base) => Math.max(0, Math.min(base * 2, LIMIT) - base);

export function outpaintCanvas(source, edges) {
  if (!edges || !EDGES.every((e) => Number.isSafeInteger(edges[e]) && edges[e] >= 0 && edges[e] % STEP === 0) || !EDGES.some((e) => edges[e] > 0))
    throw new ApiError('先把至少一条边往外拉');
  const width = source.width + edges.left + edges.right;
  const height = source.height + edges.top + edges.bottom;
  if (width > Math.min(LIMIT, source.width * 2) || height > Math.min(LIMIT, source.height * 2)) throw new ApiError('扩图后的宽高不能超过原图的 2 倍或 4096');
  if (width * height > MAX_SOURCE_AREA) throw new ApiError('扩得太大，手机内存不够');
  return { width, height };
}

/** Ratio preset: grows the short direction evenly on both sides; null when already that shape or out of room. */
export function ratioEdges(W, H, r) {
  const snap = (v) => Math.round(v / STEP) * STEP;
  if (Math.abs(W / H - r) < 0.01) return null;
  if (r > W / H) {
    const extra = snap(H * r - W);
    if (extra < STEP || extra > room(W)) return null;
    const left = Math.floor(extra / 2 / STEP) * STEP;
    return { top: 0, bottom: 0, left, right: extra - left };
  }
  const extra = snap(W / r - H);
  if (extra < STEP || extra > room(H)) return null;
  const top = Math.floor(extra / 2 / STEP) * STEP;
  return { left: 0, right: 0, top, bottom: extra - top };
}

/** One edge alone, or Opus (each block is free): draw edge by edge; otherwise the whole canvas at once. */
export function recommendMode(edges, opus) {
  return EDGES.filter((e) => edges[e] > 0).length === 1 || opus ? 'edges' : 'whole';
}

/**
 * The requests to make. 'whole': one request for the grown canvas (scaled to one megapixel).
 * 'edges': one block per grown edge, each a strip of new area plus some of the picture next to it,
 * drawn in turn on the canvas grown so far.
 */
export function outpaintSteps(source, edges, mode) {
  const canvas = outpaintCanvas(source, edges);
  if (mode === 'whole') return [{ prev: { ...source }, edges: { ...edges }, rect: { x: 0, y: 0, ...canvas }, size: inpaintSize(canvas.width, canvas.height), canvas, applied: { ...edges } }];
  if (mode !== 'edges') throw new ApiError('扩图画法无效');
  let width = source.width;
  let height = source.height;
  const applied = { ...EMPTY };
  return EDGES.filter((e) => edges[e] > 0).map((edge) => {
    const prev = { width, height };
    const horizontal = edge === 'left' || edge === 'right';
    const depth = Math.min(horizontal ? width : height, Math.max(128, edges[edge]));
    if (horizontal) width += edges[edge];
    else height += edges[edge];
    applied[edge] = edges[edge];
    const rect = horizontal
      ? { x: edge === 'left' ? 0 : width - edges[edge] - depth, y: 0, width: edges[edge] + depth, height }
      : { x: 0, y: edge === 'top' ? 0 : height - edges[edge] - depth, width, height: edges[edge] + depth };
    return { prev, edges: { ...EMPTY, [edge]: edges[edge] }, rect, size: inpaintSize(rect.width, rect.height), canvas: { width, height }, applied: { ...applied }, edge };
  });
}

/** Distance into the kept picture (negative inside the new area). */
function distance(x, y, prev, edges) {
  return Math.min(
    edges.left ? x - edges.left : Infinity,
    edges.right ? edges.left + prev.width - 1 - x : Infinity,
    edges.top ? y - edges.top : Infinity,
    edges.bottom ? edges.top + prev.height - 1 - y : Infinity,
  );
}

/** The canvas grown by `edges`, new area transparent. */
export function expand(src, edges) {
  const c = makeCanvas(src.width + edges.left + edges.right, src.height + edges.top + edges.bottom);
  try {
    c.getContext('2d').drawImage(src, edges.left, edges.top);
    return c;
  } catch (e) {
    releaseCanvas(c);
    throw e;
  }
}

/** Full-size mask: the new area plus a thin band of the old picture along it. */
export function outpaintMask(step) {
  const { canvas, prev, edges } = step;
  const m = makeCanvas(canvas.width, canvas.height);
  try {
    const ctx = m.getContext('2d');
    ctx.fillStyle = '#fff';
    if (edges.left) ctx.fillRect(0, 0, edges.left + OVERLAP, canvas.height);
    if (edges.right) ctx.fillRect(edges.left + prev.width - OVERLAP, 0, edges.right + OVERLAP, canvas.height);
    if (edges.top) ctx.fillRect(0, 0, canvas.width, edges.top + OVERLAP);
    if (edges.bottom) ctx.fillRect(0, edges.top + prev.height - OVERLAP, canvas.width, edges.bottom + OVERLAP);
    return m;
  } catch (e) {
    releaseCanvas(m);
    throw e;
  }
}

/** Character positions are relative to the original picture: move them into this step's region. */
function centerMapper(original, applied, rect) {
  const clamp = (n) => Math.max(0, Math.min(1, n));
  return (c) => ({
    x: clamp((c.x * original.width + applied.left - rect.x) / rect.width),
    y: clamp((c.y * original.height + applied.top - rect.y) / rect.height),
  });
}

export async function buildOutpaintStep(draft, helpers, canvasNow, original, step, { dryRun = false } = {}) {
  const grown = dryRun ? { width: step.canvas.width, height: step.canvas.height } : expand(canvasNow, step.edges);
  let mask;
  try {
    mask = dryRun ? null : outpaintMask(step);
    // applied before this step (edges done so far, minus this one)
    const before = { ...step.applied };
    for (const e of EDGES) before[e] -= step.edges[e] || 0;
    const offset = { left: before.left + step.edges.left, top: before.top + step.edges.top };
    const built = await buildInpaint(draft, helpers, {
      source: grown,
      mask,
      dryRun,
      plan: { rect: step.rect, size: step.size, k: 1 },
      transformCenter: centerMapper(original, offset, step.rect),
    });
    return { ...built, grown };
  } catch (e) {
    if (!dryRun) releaseCanvas(grown);
    throw e;
  } finally {
    releaseCanvas(mask);
  }
}

/** Blends a generated block into the grown canvas: new area fully, the old picture fading out over 8 px. */
export async function compositeStep(grown, generated, step) {
  let gen, patch;
  try {
    gen = await createImageBitmap(new Blob([generated], { type: 'image/png' }));
    const { rect, prev, edges } = step;
    patch = makeCanvas(rect.width, rect.height);
    const pctx = patch.getContext('2d');
    pctx.imageSmoothingQuality = 'high';
    pctx.drawImage(gen, 0, 0, rect.width, rect.height);
    const pd = pctx.getImageData(0, 0, rect.width, rect.height).data;
    const ctx = grown.getContext('2d');
    const od = ctx.getImageData(rect.x, rect.y, rect.width, rect.height);
    const o = od.data;
    for (let y = 0; y < rect.height; y++)
      for (let x = 0; x < rect.width; x++) {
        const d = distance(x + rect.x, y + rect.y, prev, edges);
        if (d >= OVERLAP) continue;
        const w = d < 0 ? 1 : (OVERLAP - d) / (OVERLAP + 1);
        const i = (y * rect.width + x) * 4;
        for (let c = 0; c < 3; c++) o[i + c] = Math.round(o[i + c] * (1 - w) + pd[i + c] * w);
        o[i + 3] = d < 0 ? 255 : Math.round(o[i + 3] * (1 - w) + 255 * w);
      }
    ctx.putImageData(od, rect.x, rect.y);
    return grown;
  } finally {
    gen?.close?.();
    releaseCanvas(patch);
  }
}

/** Runs every step and returns the final PNG (with the last request's generation info). */
export async function runOutpaint(draft, helpers, source, edges, mode, generate, onStep) {
  const steps = outpaintSteps(source, edges, mode);
  let canvas = source;
  let last = null;
  const picks = [];
  try {
    for (let i = 0; i < steps.length; i++) {
      onStep?.(i, steps.length);
      const built = await buildOutpaintStep(draft, helpers, canvas, source, steps[i]);
      if (canvas !== source) releaseCanvas(canvas);
      canvas = built.grown;
      picks.push(...(built.picks || []));
      last = await generate(built.request);
      await compositeStep(canvas, last, steps[i]);
    }
    return { png: copyTextChunks(last, await pngBytes(canvas)), picks };
  } finally {
    if (canvas !== source) releaseCanvas(canvas);
  }
}
