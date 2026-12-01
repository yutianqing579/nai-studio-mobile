// 增强 (Enhance): img2img of a picture with its own prompt, optionally at a larger size, like NovelAI's
// "Enhance". Magnitudes, sizes and the V5 Max mode follow NovelAI Prompt Studio's
// electron/imageOperations.js (GPL-3.0), which follows the official client.
import { h, sheet, toast, segmented, btn, debounce } from './ui.js';
import * as store from './store.js';
import { state } from './store.js';
import * as nai from './nai.js';
import { MODELS, MEDIUM_FIXED } from './models.js';
import { asPngBlob } from './storage.js';

const MAX_AREA = 3145728;
export const ENHANCE_MAGNITUDES = [
  { strength: 0.2, noise: 0 },
  { strength: 0.4, noise: 0 },
  { strength: 0.5, noise: 0 },
  { strength: 0.6, noise: 0 },
  { strength: 0.7, noise: 0.1 },
];

export function enhanceSize(width, height, scale) {
  const snap = (n) => Math.max(64, Math.round(Math.floor(n * scale) / 64) * 64);
  return { width: snap(width), height: snap(height) };
}

/** The sizes this picture can be enhanced at: 1, 1.5, 2 (not for the standard sizes) and V5's 'max'. */
export function enhanceScales(width, height, model) {
  if (!MODELS[model]?.img2img) return [];
  const standard = (width === 832 && height === 1216) || (width === 1216 && height === 832);
  const scales = (standard ? [1, 1.5] : [1, 1.5, 2]).filter((s) => {
    const size = enhanceSize(width, height, s);
    return size.width * size.height <= MAX_AREA && size.width <= 2048 && size.height <= 2048;
  });
  if (model.startsWith('nai-diffusion-5-') && width * height < 2516582.4) scales.push('max');
  return scales;
}

/** What Max gives back: about twice the size, capped at 3.1 megapixels. */
export function maxEnhanceResultSize(width, height) {
  const ratio = Math.min(2, Math.sqrt(MAX_AREA / (width * height)));
  return { width: Math.floor(width * ratio), height: Math.floor(height * ratio) };
}

/** The size Max is priced at. */
export function maxEnhanceTargetSize(width, height) {
  const w = Math.floor(width / 16) * 32;
  const h = Math.floor(height / 16) * 32;
  const ratio = Math.min(1, Math.sqrt(MAX_AREA / (w * h)));
  let r = { width: 32 * Math.round((w * ratio) / 32), height: 32 * Math.round((h * ratio) / 32) };
  if (r.width * r.height > MAX_AREA) r = { width: 32 * Math.floor((w * ratio) / 32), height: 32 * Math.floor((h * ratio) / 32) };
  return r;
}

/** The official client adds this so the result does not stay soft. */
export function applyEnhancePromptAdd(prompt) {
  if (prompt.includes('upscaled, blurry')) return prompt;
  const addition = ', -2::upscaled, blurry::,';
  const at = prompt.search(/(?:^|\s|[,.:[\]{}、。])text:(?!:)/i);
  return at < 0 ? prompt + addition : prompt.slice(0, at) + addition + prompt.slice(at);
}

/**
 * Builds the enhance request.
 * draft: the picture's own prompt and settings; source: { blob, width, height, seed };
 * opts: { magnitude 1–5, scale, steps, dryRun }
 */
export async function buildEnhance(draft, helpers, source, { magnitude = 2, scale = 1.5, steps, dryRun = false } = {}) {
  const caps = MODELS[draft.model];
  if (!caps?.img2img) throw new nai.ApiError(`${caps?.name || '这个模型'}不能增强`);
  const scales = enhanceScales(source.width, source.height, draft.model);
  if (!scales.includes(scale)) throw new nai.ApiError('这个尺寸或模型不支持这一档');
  const values = ENHANCE_MAGNITUDES[magnitude - 1];
  if (!values) throw new nai.ApiError('增强幅度无效');
  const size = scale === 'max' ? { width: source.width, height: source.height } : enhanceSize(source.width, source.height, scale);
  const d = structuredClone(draft);
  const stepsFixed = caps.effort && d.effort === 'Medium';
  if (!stepsFixed && Number.isFinite(steps)) d.steps = Math.max(1, Math.min(50, Math.round(steps)));
  Object.assign(d, size);
  d.base = { key: '__enhance', ...values };
  const h2 = { ...helpers, baseImage: (base, w, hh, model) => nai.prepareBaseImage(source.blob, w, hh, model) };
  const seed = Number.isFinite(source.seed) ? source.seed : undefined;
  const built = await nai.buildRequest(d, h2, { dryRun, seed: dryRun ? 1 : seed });
  const p = built.request.parameters;
  if (scale === 'max') p.upscaled_enhance = true;
  else {
    const prompt = applyEnhancePromptAdd(built.request.input);
    built.request.input = prompt;
    p.prompt = prompt;
    p.v4_prompt.caption.base_caption = prompt;
  }
  const result = scale === 'max' ? maxEnhanceResultSize(source.width, source.height) : size;
  return { ...built, size, result, steps: p.steps, stepsFixed, stored: { ...d, base: null } };
}

export function estimateEnhance(built, subscription) {
  const priced = structuredClone(built.request);
  if (priced.parameters.upscaled_enhance) Object.assign(priced.parameters, maxEnhanceTargetSize(priced.parameters.width, priced.parameters.height));
  return nai.estimate(priced, subscription, 1, built.pendingEncodes || 0);
}

const SCALE_LABEL = (s) => (s === 'max' ? 'Max' : `${s}×`);

/** The 增强 sheet for a library picture. onResult(record) gets the new picture. */
export async function openEnhance(rec, onResult) {
  const blob = (await store.blobs(rec.id))?.png;
  if (!blob) return toast('找不到这张图', 'error');
  const imageDraft = await store.imageToDraft(rec).catch(() => null);
  const draft = imageDraft || structuredClone(state.draft);
  const source = { blob: await asPngBlob(blob), width: rec.width, height: rec.height, seed: rec.seed ?? undefined };
  const scales = enhanceScales(rec.width, rec.height, draft.model);
  if (!scales.length) return toast(`${MODELS[draft.model]?.name || '这个模型'}不能增强（V4 不支持图生图）`, 'error');
  const caps = MODELS[draft.model];
  const stepsFixed = caps.effort && draft.effort === 'Medium';
  let magnitude = 2;
  let scale = scales.includes(1.5) ? 1.5 : scales[0];
  const sourceSteps = stepsFixed ? MEDIUM_FIXED.steps : draft.steps;
  let steps = stepsFixed ? MEDIUM_FIXED.steps : state.draft.steps || draft.steps;
  let ok = false;
  const info = h('div.enh-info');
  const cost = h('div.ip-cost');
  const stepsOut = h('span.count-value', {}, String(steps));
  const refresh = debounce(async () => {
    try {
      const built = await buildEnhance(draft, store.helpers, source, { magnitude, scale, steps, dryRun: true });
      info.textContent = `送去 ${built.size.width}×${built.size.height}，结果约 ${built.result.width}×${built.result.height} · ${built.steps} 步`;
      ok = true;
      if (state.settings.connection === 'relay') cost.textContent = '按中转站计费';
      else {
        const e = estimateEnhance(built, state.subscription);
        cost.textContent = e.free ? '预计免费（Opus 免费范围内）' : `预计 ${e.anlas} Anlas${state.subscription ? '' : '（连接后才知道是否免费）'}`;
      }
    } catch (e) {
      ok = false;
      info.textContent = '';
      cost.textContent = e.message;
    }
  }, 150);
  const setSteps = (n) => {
    steps = Math.max(1, Math.min(50, n));
    stepsOut.textContent = String(steps);
    refresh();
  };
  const stepper = stepsFixed
    ? h('div.help', {}, 'Medium 固定 14 步')
    : h(
        'div.enh-steps',
        {},
        h('div.counter.small', {},
          h('button.icon-btn', { type: 'button', onclick: () => setSteps(steps - 1), title: '少一步' }, h('i.ri-subtract-line')),
          stepsOut,
          h('button.icon-btn', { type: 'button', onclick: () => setSteps(steps + 1), title: '多一步' }, h('i.ri-add-line')),
        ),
        steps !== sourceSteps ? btn(`用原图的 ${sourceSteps} 步`, (e) => {
          setSteps(sourceSteps);
          e.currentTarget.remove();
        }, { cls: 'ghost small' }) : null,
      );
  sheet({
    title: '增强',
    content: h(
      'div.enhance',
      {},
      h('p.help', {}, imageDraft ? '用这张图自己的提示词和参数再细化一遍，结果另存一张。' : '这张图没有生成信息，用工作台当前的提示词和参数。'),
      h('div.field', {}, h('label', {}, '幅度'), segmented([1, 2, 3, 4, 5].map((n) => [n, String(n)]), magnitude, (v) => {
        magnitude = v;
        refresh();
      }), h('div.help', {}, '越大变化越多；1 只做轻微修整。')),
      h('div.field', {}, h('label', {}, '放大'), segmented(scales.map((s) => [s, SCALE_LABEL(s)]), scale, (v) => {
        scale = v;
        refresh();
      }), scales.includes('max') ? h('div.help', {}, 'Max 是 V5 的增强档，结果约放大到 2 倍。') : null),
      h('div.field', {}, h('label', {}, '步数'), stepper),
      info,
      cost,
    ),
    actions: [
      { label: '取消', cls: 'ghost' },
      {
        label: '开始增强',
        cls: 'primary',
        icon: 'ri-sparkling-line',
        onClick: () => {
          const st = state.settings;
          if (st.connection === 'official' && !st.token) return toast('先在「设置」里填写 NovelAI 持久令牌', 'error'), false;
          if (!ok) return toast(cost.textContent || '还不能开始', 'error'), false;
          const opts = { magnitude, scale, steps };
          toast('开始增强…');
          const extra = { picks: [] };
          store
            .runOperation('增强', async () => {
              const built = await buildEnhance(draft, store.helpers, source, opts);
              extra.picks = built.picks;
              extra.seed = built.seed;
              extra.draft = { ...built.stored, seedLocked: false };
              return [await nai.generate(state.settings, built.request)];
            }, rec, extra)
            .then((last) => {
              toast('增强完成，已存进图库');
              if (last) onResult?.(last);
            })
            .catch((e) => toast(e.message, 'error'));
        },
      },
    ],
  });
  refresh();
}
