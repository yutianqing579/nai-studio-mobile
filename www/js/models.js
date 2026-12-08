// Model capabilities, mirrored from NovelAI Prompt Studio's params.ts.
const UC_ALL = ['Heavy', 'Light', 'Furry Focus', 'Human Focus', 'None'];
const UC_V4 = ['Heavy', 'Light', 'None'];

// Precise Reference differs by generation (docs.novelai.net/en/image/precisereference):
// V5 adds Outfit and "prefer same outfit", has no Fidelity, strength runs 0–5.
export const PRECISE_V45 = { outfit: false, fidelity: true, strengthMax: 1 };
export const PRECISE_V5 = { outfit: true, fidelity: false, strengthMax: 5 };
export const PRECISE_KINDS = [
  ['character', '角色'],
  ['style', '画风'],
  ['character&style', '角色和画风'],
  ['costume', '服装'],
];

/** The value NovelAI expects for a reference: the kind plus V5's "prefer same outfit". null = not sent. */
export function preciseWire(ref, pc) {
  const kind = ref.type || 'character&style';
  if (!pc) return null;
  if (!pc.outfit) {
    if (kind === 'costume') return null;
    return kind === 'character_mainoutfit' ? 'character' : kind === 'character&style_anyoutfit' ? 'character&style' : kind;
  }
  if (kind === 'character') return keepsOutfit(ref) ? 'character_mainoutfit' : 'character';
  if (kind === 'character&style') return keepsOutfit(ref) ? 'character&style' : 'character&style_anyoutfit';
  return kind;
}
/** Default: on for Character & Style, off for Character (as in the official client). */
export const keepsOutfit = (ref) => (ref.keepOutfit ?? ref.type !== 'character');

export const MODELS = {
  'nai-diffusion-5-full': {
    name: 'V5 Full', effort: true, noise: false, qualities: ['None', 'Standard', 'Light'], ucPresets: UC_ALL,
    maxCharacters: 22, vibe: false, precise: PRECISE_V5, img2img: true, defaults: { steps: 23, scale: 7 },
  },
  'nai-diffusion-5-curated': {
    name: 'V5 Curated', effort: false, noise: false, qualities: ['None', 'Standard', 'Light'], ucPresets: UC_ALL,
    maxCharacters: 22, vibe: false, precise: PRECISE_V5, img2img: true, defaults: { steps: 23, scale: 7 },
  },
  'nai-diffusion-4-5-full': {
    name: 'V4.5 Full', effort: false, noise: true, qualities: ['None', 'Standard'], ucPresets: UC_ALL,
    maxCharacters: 6, vibe: true, precise: PRECISE_V45, img2img: true, defaults: { steps: 23, scale: 5 },
  },
  'nai-diffusion-4-5-curated': {
    name: 'V4.5 Curated', effort: false, noise: true, qualities: ['None', 'Standard'],
    ucPresets: ['Heavy', 'Light', 'Human Focus', 'None'],
    maxCharacters: 6, vibe: true, precise: PRECISE_V45, img2img: true, defaults: { steps: 23, scale: 5 },
  },
  'nai-diffusion-4-full': {
    name: 'V4 Full', effort: false, noise: true, qualities: ['None', 'Standard'], ucPresets: UC_V4,
    maxCharacters: 6, vibe: false, precise: null, img2img: false, defaults: { steps: 23, scale: 5.5 },
  },
  'nai-diffusion-4-curated-preview': {
    name: 'V4 Curated', effort: false, noise: true, qualities: ['None', 'Standard'], ucPresets: UC_V4,
    maxCharacters: 6, vibe: false, precise: null, img2img: false, defaults: { steps: 23, scale: 5.5 },
  },
};
export const MODEL_ORDER = Object.keys(MODELS);

/** Parts of the draft that would be removed by switching models. */
export function modelLosses(draft, model) {
  const caps = MODELS[model];
  const lost = [];
  if (!caps.vibe && draft.vibes.length) lost.push('Vibe');
  if (!caps.precise && draft.precise.length) lost.push('精确参考');
  if (caps.precise && !caps.precise.outfit && draft.precise.some((r) => r.type === 'costume')) lost.push('服装参考');
  if (!caps.img2img && draft.base) lost.push('底图');
  if (draft.characters.length > caps.maxCharacters) lost.push(`超出 ${caps.maxCharacters} 个的角色`);
  return lost;
}

export const MEDIUM_FIXED = { steps: 14, sampler: 'k_euler_ancestral', uc: 'Heavy' };

export const SAMPLERS = [
  ['k_euler_ancestral', 'Euler Ancestral'],
  ['k_euler', 'Euler'],
  ['k_dpmpp_2s_ancestral', 'DPM++ 2S Ancestral'],
  ['k_dpmpp_2m_sde', 'DPM++ 2M SDE'],
  ['k_dpmpp_2m', 'DPM++ 2M'],
  ['k_dpmpp_sde', 'DPM++ SDE'],
];
export const NOISE_SCHEDULES = ['karras', 'exponential', 'polyexponential'];

export const QUALITY_LABEL = { None: '关', Standard: '标准', Light: '轻量' };
export const UC_LABEL = { Heavy: '重度', Light: '轻度', 'Furry Focus': '兽人', 'Human Focus': '人物', None: '关' };
export const HINTS = { None: 0, Standard: 1, Heavy: 2, Light: 3, 'Human Focus': 4, 'Furry Focus': 5 };

export const SIZE_PRESETS = [
  { id: 'portrait', name: '竖图', width: 832, height: 1216 },
  { id: 'landscape', name: '横图', width: 1216, height: 832 },
  { id: 'square', name: '方图', width: 1024, height: 1024 },
  { id: 'tall', name: '手机', width: 768, height: 1344 },
  { id: 'wide', name: '宽屏', width: 1344, height: 768 },
  { id: 'big-portrait', name: '大竖图', width: 1024, height: 1536 },
  { id: 'big-landscape', name: '大横图', width: 1536, height: 1024 },
  { id: 'big-square', name: '大方图', width: 1472, height: 1472 },
];

export const DIRECTOR_TOOLS = [
  { id: 'bg-removal', name: '去背景', icon: 'ri-scissors-cut-line', expensive: true },
  { id: 'lineart', name: '线稿', icon: 'ri-pen-nib-line' },
  { id: 'sketch', name: '草图', icon: 'ri-sketching' },
  { id: 'colorize', name: '上色', icon: 'ri-palette-line', prompt: true },
  { id: 'emotion', name: '换表情', icon: 'ri-emotion-line', prompt: true },
  { id: 'declutter', name: '去杂物', icon: 'ri-eraser-line', expensive: true },
];
export const EMOTIONS = [
  ['neutral', '平静'], ['happy', '开心'], ['sad', '难过'], ['angry', '生气'], ['scared', '害怕'],
  ['surprised', '惊讶'], ['tired', '疲惫'], ['excited', '兴奋'], ['nervous', '紧张'], ['thinking', '思考'],
  ['confused', '困惑'], ['shy', '害羞'], ['disgusted', '嫌弃'], ['smug', '得意'], ['bored', '无聊'],
  ['laughing', '大笑'], ['irritated', '烦躁'], ['aroused', '动情'], ['embarrassed', '尴尬'], ['worried', '担心'],
  ['love', '爱心'], ['determined', '坚定'], ['hurt', '受伤'], ['playful', '调皮'],
];

export const DEFAULT_DRAFT = {
  model: 'nai-diffusion-4-5-full',
  effort: null,
  prompt: '1girl, solo, looking at viewer, smile, upper body, outdoors, sunlight',
  negative: '',
  characters: [],
  aiPositions: true,
  width: 832,
  height: 1216,
  steps: 28,
  scale: 5,
  rescale: 0,
  sampler: 'k_euler_ancestral',
  noise: 'karras',
  quality: 'Standard',
  uc: 'Heavy',
  seed: null,
  seedLocked: false,
  base: null,
  vibes: [],
  precise: [],
};

export const GRID_COLS = 'ABCDE';
export function gridCenter(cell = 'C3') {
  return { x: Math.round(((cell.charCodeAt(0) - 65) * 0.2 + 0.1) * 10) / 10, y: Math.round(((Number(cell[1]) - 1) * 0.2 + 0.1) * 10) / 10 };
}
export function gridCellFromCenter(c) {
  if (!c || !Number.isFinite(c.x) || !Number.isFinite(c.y)) return 'C3';
  const col = Math.min(4, Math.max(0, Math.round((c.x - 0.1) / 0.2)));
  const row = Math.min(4, Math.max(0, Math.round((c.y - 0.1) / 0.2)));
  return GRID_COLS[col] + (row + 1);
}

export const MAX_EDGE = 2048;
export const MAX_AREA = 1536 * 2048;
export function fitSize(width, height) {
  if (![width, height].every((n) => Number.isFinite(n) && n > 0)) return { width: 832, height: 1216 };
  const scale = Math.min(1, Math.sqrt(MAX_AREA / (width * height)), MAX_EDGE / width, MAX_EDGE / height);
  const snap = (n) => Math.min(MAX_EDGE, Math.max(64, Math.round(n / 64) * 64));
  const near = { width: snap(width * scale), height: snap(height * scale) };
  if (near.width * near.height <= MAX_AREA) return near;
  const ratio = width / height;
  const steps = (n) => [Math.floor(n / 64), Math.ceil(n / 64)].map((k) => Math.min(MAX_EDGE, Math.max(64, k * 64)));
  let best = null;
  for (const w of steps(width * scale))
    for (const h of steps(height * scale)) {
      if (w * h > MAX_AREA) continue;
      const off = Math.abs(Math.log(w / h / ratio));
      if (!best || off < best.off - 1e-9 || (off < best.off + 1e-9 && w * h > best.width * best.height)) best = { width: w, height: h, off };
    }
  return best ? { width: best.width, height: best.height } : { width: 832, height: 1216 };
}

/** Keeps draft settings valid for the selected model. */
export function normalizeDraft(d) {
  const caps = MODELS[d.model] || MODELS[DEFAULT_DRAFT.model];
  if (!MODELS[d.model]) d.model = DEFAULT_DRAFT.model;
  d.effort = caps.effort ? (d.effort === 'Medium' ? 'Medium' : 'High') : null;
  if (!caps.qualities.includes(d.quality)) d.quality = 'Standard';
  if (!caps.ucPresets.includes(d.uc)) d.uc = 'Heavy';
  if (!SAMPLERS.some(([id]) => id === d.sampler)) d.sampler = 'k_euler_ancestral';
  if (!NOISE_SCHEDULES.includes(d.noise)) d.noise = 'karras';
  d.steps = Math.min(50, Math.max(1, Math.round(Number(d.steps) || caps.defaults.steps)));
  d.scale = Math.min(10, Math.max(0, Number(d.scale) || 0));
  d.rescale = Math.min(1, Math.max(0, Number(d.rescale) || 0));
  d.characters ||= [];
  d.vibes ||= [];
  d.precise ||= [];
  if (!caps.vibe) d.vibes = [];
  const pc = caps.precise;
  if (!pc) d.precise = [];
  else {
    if (!pc.outfit) d.precise = d.precise.filter((r) => r.type !== 'costume');
    for (const r of d.precise) r.strength = Math.min(pc.strengthMax, Math.max(0, Number(r.strength ?? 1)));
  }
  // Medium cannot take precise references
  if (caps.effort && d.effort === 'Medium' && d.precise.length) d.effort = 'High';
  if (!caps.img2img) d.base = null;
  return d;
}

// ---------- inpainting (mirrors NovelAI Prompt Studio's shared/inpaint.ts) ----------
export const INPAINT_MODELS = {
  'nai-diffusion-5-full': 'nai-diffusion-5-full-inpainting',
  'nai-diffusion-5-full-medium': 'nai-diffusion-5-full-medium-inpainting',
  'nai-diffusion-5-curated': 'nai-diffusion-4-5-curated-inpainting',
  'nai-diffusion-4-5-full': 'nai-diffusion-4-5-full-inpainting',
  'nai-diffusion-4-5-curated': 'nai-diffusion-4-5-curated-inpainting',
  'nai-diffusion-4-full': 'nai-diffusion-4-full-inpainting',
  'nai-diffusion-4-curated-preview': 'nai-diffusion-4-curated-inpainting',
};

const INPAINT_PRESETS = [
  { width: 1024, height: 1024 },
  { width: 832, height: 1216 },
  { width: 1216, height: 832 },
  { width: 768, height: 1344 },
  { width: 1344, height: 768 },
];

/** Size sent to NovelAI for a crop of width×height (kept within one megapixel). */
export function inpaintSize(width, height) {
  if (![width, height].every((n) => Number.isFinite(n) && n > 0)) throw new Error('尺寸无效');
  const area = width * height;
  if (area >= 0.8 * 1048576 && area <= 1048576)
    return { width: Math.max(64, Math.floor(width / 64) * 64), height: Math.max(64, Math.floor(height / 64) * 64) };
  const scale = Math.sqrt(1048576 / area);
  return {
    width: Math.max(64, Math.floor(Math.floor(width * scale) / 64) * 64),
    height: Math.max(64, Math.floor(Math.floor(height * scale) / 64) * 64),
  };
}

/** The region to repaint: the whole image up to 1MP, otherwise a preset-shaped box around the mask. */
export function inpaintRect(mask, image) {
  if (image.width * image.height <= 1048576) return { x: 0, y: 0, width: image.width, height: image.height };
  const ratio = mask.width / mask.height;
  const preset = INPAINT_PRESETS.reduce((best, item) =>
    Math.abs(Math.log(item.width / item.height / ratio)) < Math.abs(Math.log(best.width / best.height / ratio)) ? item : best,
  );
  const width = Math.min(image.width, Math.max(preset.width, Math.ceil(mask.width + 128)));
  const height = Math.min(image.height, Math.max(preset.height, Math.ceil(mask.height + 128)));
  return {
    x: Math.max(0, Math.min(image.width - width, Math.round(mask.x + mask.width / 2 - width / 2))),
    y: Math.max(0, Math.min(image.height - height, Math.round(mask.y + mask.height / 2 - height / 2))),
    width,
    height,
  };
}
