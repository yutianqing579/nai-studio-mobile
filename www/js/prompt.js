// Prompt text: splitting into tags, weights, automatic quality / undesired templates and random pools.
// Templates follow NovelAI Prompt Studio (GPL-3.0), which follows NovelAI's docs and official client.

export const normTag = (t) =>
  String(t || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');

const WEIGHT_RE = /^\s*(-?\d+(?:\.\d*)?|-?\.\d+)::/;

/** Finds where a "Text:" block starts (everything after it is literal text for the image). */
export function findTextBlockStart(source = '') {
  const m = /(^|[,，\n])\s*(text\s*:)/i.exec(source);
  if (!m) return -1;
  return m.index + m[0].length - m[2].length;
}

/** Splits a prompt into chips. Each chip keeps its raw text so untouched chips round-trip exactly. */
export function parseChips(raw = '') {
  const src = String(raw || '');
  const chips = [];
  const textAt = findTextBlockStart(src);
  const body = textAt >= 0 ? src.slice(0, textAt) : src;
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /[\s,，]/.test(body[i])) i++;
    if (i >= body.length) break;
    let start = i;
    let depth = 0;
    const weighted = WEIGHT_RE.exec(body.slice(i));
    if (weighted) {
      // a weight group runs to its closing "::" (may contain commas)
      const open = i + weighted[0].length;
      const close = body.indexOf('::', open);
      if (close >= 0) {
        i = close + 2;
        chips.push(makeChip(body.slice(start, i).trim()));
        continue;
      }
      i = body.length;
      chips.push(makeChip(body.slice(start).trim()));
      continue;
    }
    while (i < body.length) {
      const c = body[i];
      if (c === '{' || c === '[' || c === '(') depth++;
      else if (c === '}' || c === ']' || c === ')') depth = Math.max(0, depth - 1);
      else if ((c === ',' || c === '，' || c === '\n') && depth === 0) break;
      i++;
    }
    const piece = body.slice(start, i).trim();
    if (piece) chips.push(makeChip(piece));
  }
  if (textAt >= 0) chips.push({ raw: src.slice(textAt).trim(), text: src.slice(textAt).trim(), weight: 1, kind: 'text' });
  return chips;
}

export function makeChip(raw) {
  const chip = { raw, text: raw, weight: 1, kind: 'tag' };
  if (/^__[^_\s][^\n]*?__$/.test(raw)) {
    chip.kind = 'random';
    return chip;
  }
  const w = /^\s*(-?\d+(?:\.\d*)?|-?\.\d+)::([\s\S]*?)(?:::)?\s*$/.exec(raw);
  if (w) {
    chip.weight = Number(w[1]);
    chip.text = w[2].trim();
    return chip;
  }
  let text = raw;
  let weight = 1;
  for (let guard = 0; guard < 20; guard++) {
    if (text.startsWith('{') && text.endsWith('}')) {
      weight *= 1.05;
      text = text.slice(1, -1).trim();
    } else if (text.startsWith('[') && text.endsWith(']')) {
      weight /= 1.05;
      text = text.slice(1, -1).trim();
    } else break;
  }
  chip.text = text;
  chip.weight = Math.round(weight * 1000) / 1000;
  return chip;
}

export const fmtWeight = (w) => String(Math.round(w * 100) / 100);

export function serializeChip(chip) {
  if (!chip.edited) return chip.raw;
  if (chip.kind !== 'tag') return chip.text;
  if (Math.abs(chip.weight - 1) < 0.001) return chip.text;
  return `${fmtWeight(chip.weight)}::${chip.text}::`;
}

export function chipsToString(chips) {
  return chips.map(serializeChip).filter(Boolean).join(', ');
}

export function editChip(chip, patch) {
  return { ...chip, ...patch, edited: true };
}

/** Normalized single tags in a prompt, used for search and translation. */
export function promptTags(raw) {
  const out = [];
  for (const chip of parseChips(raw)) {
    if (chip.kind !== 'tag') continue;
    for (const part of chip.text.split(/[,，]/)) {
      const t = normTag(part.replace(/^[{[]+|[}\]]+$/g, '').replace(/^-?\d*\.?\d+::|::$/g, ''));
      if (t) out.push(t);
    }
  }
  return out;
}

// ---------- automatic quality / undesired content ----------

const V45_FULL_HEAVY =
  'lowres, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, dithering, halftone, screentone, multiple views, logo, too many watermarks, negative space, blank page';
const V45_FULL_LIGHT =
  'lowres, artistic error, scan artifacts, worst quality, bad quality, jpeg artifacts, multiple views, very displeasing, too many watermarks, negative space, blank page';
const V45_FULL_FURRY =
  '{worst quality}, distracting watermark, unfinished, bad quality, {widescreen}, upscale, {sequence}, {{grandfathered content}}, blurred foreground, chromatic aberration, sketch, everyone, [sketch background], simple, [flat colors], ych (character), outline, multiple scenes, [[horror (theme)]], comic';
const V45_FULL_HUMAN = `${V45_FULL_HEAVY}, @_@, mismatched pupils, glowing eyes, bad anatomy`;

export const PROFILES = {
  v5: {
    quality: 'very aesthetic, masterpiece, no text',
    uc: {
      'Furry Focus': V45_FULL_FURRY,
      Heavy: V45_FULL_HEAVY,
      Light:
        'lowres, bad hands, bad anatomy, artistic error, sepia, white haze, worst quality, very displeasing, jpeg artifacts, 0::ai-generated::',
      'Human Focus': V45_FULL_HUMAN,
    },
  },
  v45Full: {
    quality: 'very aesthetic, masterpiece, no text',
    qualityAlt: ['location, very aesthetic, masterpiece, no text'],
    uc: { 'Furry Focus': V45_FULL_FURRY, Heavy: V45_FULL_HEAVY, Light: V45_FULL_LIGHT, 'Human Focus': V45_FULL_HUMAN },
  },
  v45Curated: {
    quality: 'very aesthetic, masterpiece, no text, -0.8::feet::, rating:general',
    qualityAlt: ['location, masterpiece, no text, -0.8::feet::, rating:general'],
    uc: {
      Heavy:
        'blurry, lowres, upscaled, artistic error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, halftone, multiple views, logo, too many watermarks, negative space, blank page',
      Light:
        'blurry, lowres, upscaled, artistic error, scan artifacts, jpeg artifacts, logo, too many watermarks, negative space, blank page',
      'Human Focus':
        'blurry, lowres, upscaled, artistic error, film grain, scan artifacts, bad anatomy, bad hands, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, halftone, multiple views, logo, too many watermarks, @_@, mismatched pupils, glowing eyes, negative space, blank page',
    },
  },
  v4Full: {
    quality: 'no text, best quality, very aesthetic, absurdres',
    uc: {
      Heavy:
        'blurry, lowres, error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, multiple views, logo, too many watermarks',
      Light: 'blurry, lowres, error, worst quality, bad quality, jpeg artifacts, very displeasing',
    },
  },
  v4Curated: {
    quality: 'rating:general, best quality, very aesthetic, absurdres',
    qualityAlt: ['rating:general, amazing quality, very aesthetic, absurdres'],
    uc: {
      Heavy:
        'blurry, lowres, error, film grain, scan artifacts, worst quality, bad quality, jpeg artifacts, very displeasing, chromatic aberration, logo, dated, signature, multiple views, gigantic breasts',
      Light: 'blurry, lowres, error, worst quality, bad quality, jpeg artifacts, very displeasing, logo, dated, signature',
    },
  },
};
export const LIGHT_QUALITY = 'very aesthetic, amazing quality, no text';

export function profileFor(model = '') {
  if (model.startsWith('nai-diffusion-5-')) return PROFILES.v5;
  if (model.startsWith('nai-diffusion-4-5-curated')) return PROFILES.v45Curated;
  if (model.startsWith('nai-diffusion-4-5-')) return PROFILES.v45Full;
  if (model.startsWith('nai-diffusion-4-curated')) return PROFILES.v4Curated;
  return PROFILES.v4Full;
}

const esc = (v) =>
  String(v)
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\s+/g, '\\s+');
const templatePattern = (t) => String(t).split(',').map(esc).join('\\s*[,，]\\s*');

export function stripSuffix(raw, template) {
  const textAt = findTextBlockStart(raw);
  const boundary = textAt >= 0 ? textAt : raw.length;
  const before = raw.slice(0, boundary);
  const m = new RegExp(`(?:^|[,，]\\s*)${templatePattern(template)}(?:\\s*[,，]\\s*)?$`, 'i').exec(before);
  if (!m) return null;
  const prefix = before.slice(0, m.index).replace(/\s*[,，]\s*$/, '').trimEnd();
  const text = textAt >= 0 ? raw.slice(textAt) : '';
  return text ? (prefix.trim() ? `${prefix}, ${text}` : text) : prefix;
}

export function stripPrefix(raw, template) {
  const m = new RegExp(`^\\s*${templatePattern(template)}(?:\\s*[,，]\\s*|\\s*$)`, 'i').exec(raw);
  return m ? raw.slice(m[0].length) : null;
}

const isV4Only = (model) => model.startsWith('nai-diffusion-4-') && !model.startsWith('nai-diffusion-4-5-');

/** Adds the quality suffix and the undesired-content preset the way NovelAI's client does. */
export function expandAutomatic(prompt, negative, model, quality, uc) {
  const profile = profileFor(model);
  const suffix = quality === 'Light' ? LIGHT_QUALITY : quality === 'Standard' ? profile.quality : '';
  if (suffix && stripSuffix(prompt, suffix) === null) {
    const start = findTextBlockStart(prompt);
    const boundary = start < 0 ? prompt.length : start;
    prompt = [prompt.slice(0, boundary).trim().replace(/[,，]\s*$/, ''), suffix, prompt.slice(boundary)]
      .filter(Boolean)
      .join(', ');
  }
  let template = profile.uc[uc];
  if (template && isV4Only(model)) template += ', white blank page, blank page';
  if (template) {
    if (stripPrefix(negative, template) === null && stripPrefix(negative, `nsfw, ${template}`) === null)
      negative = [template, negative].filter(Boolean).join(', ');
    if (model.includes('-full') && !prompt.toLowerCase().includes('nsfw') && !negative.startsWith('nsfw, '))
      negative = `nsfw, ${negative}`;
  }
  return { prompt, negative };
}

/** Removes automatic text from an imported prompt so the draft shows only what the user wrote. */
export function stripAutomatic(prompt, negative, model, quality, uc) {
  const profile = profileFor(model);
  if (quality && quality !== 'None') {
    const candidates = quality === 'Light' ? [LIGHT_QUALITY] : [profile.quality, ...(profile.qualityAlt || [])];
    for (const t of candidates.sort((a, b) => b.length - a.length)) {
      const r = stripSuffix(prompt, t);
      if (r !== null) {
        prompt = r;
        break;
      }
    }
  }
  const template = profile.uc[uc];
  if (template) {
    const list = isV4Only(model) ? [`${template}, white blank page, blank page`, template] : [template];
    for (const t of list) {
      const r = stripPrefix(negative, `nsfw, ${t}`) ?? stripPrefix(negative, t);
      if (r !== null) {
        negative = r;
        break;
      }
    }
  }
  return { prompt, negative };
}

// ---------- random pools ----------

export const RANDOM_RE = /__([^_*~\n]+?)(?:\*(\d+)(r)?)?(?:~(\d*\.?\d+)-(\d*\.?\d+)(?:\/(\d*\.?\d+))?)?__/g;

export function randomTokens(text) {
  return [...String(text || '').matchAll(RANDOM_RE)].map((m) => ({
    source: m[0],
    pool: m[1],
    count: Math.min(16, Math.max(1, Number(m[2] || 1))),
    repeat: !!m[3],
    min: m[4] !== undefined ? Number(m[4]) : null,
    max: m[5] !== undefined ? Number(m[5]) : null,
    step: m[6] !== undefined ? Number(m[6]) : 0.05,
  }));
}

export function randomToken({ pool, count = 1, repeat = false, min = null, max = null, step = null }) {
  let s = `__${pool}`;
  if (count > 1 || repeat) s += `*${count}${repeat ? 'r' : ''}`;
  if (min !== null && max !== null) s += `~${min}-${max}${step && step !== 0.05 ? '/' + step : ''}`;
  return s + '__';
}

function rand() {
  return crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
}

function pickWeighted(entries) {
  const total = entries.reduce((s, e) => s + (e.chance > 0 ? e.chance : 1), 0);
  let r = rand() * total;
  for (const e of entries) {
    r -= e.chance > 0 ? e.chance : 1;
    if (r <= 0) return e;
  }
  return entries[entries.length - 1];
}

function weightTags(text, min, max, step) {
  return text
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => {
      if (/::/.test(t) || /^[{[]/.test(t)) return t;
      const n = Math.floor((max - min) / step + 1e-9);
      const w = Math.round((min + Math.floor(rand() * (n + 1)) * step) * 100) / 100;
      return Math.abs(w - 1) < 0.001 ? t : `${w}::${t}::`;
    })
    .join(', ');
}

/** Replaces random tokens with picks. Returns {text, picks}. Throws when a pool is missing. */
export function resolveRandom(text, pools) {
  const picks = [];
  const out = String(text || '').replace(RANDOM_RE, (source, name, count, repeat, min, max, step) => {
    const pool = pools.find((p) => p.name === name);
    if (!pool) throw new Error(`找不到随机池「${name}」`);
    const entries = (pool.entries || []).filter((e) => e.text.trim());
    if (!entries.length) throw new Error(`随机池「${name}」是空的`);
    const n = Math.min(16, Math.max(1, Number(count || 1)));
    const chosen = [];
    let left = [...entries];
    for (let k = 0; k < n; k++) {
      if (!left.length) break;
      const e = pickWeighted(left);
      chosen.push(e);
      if (!repeat) left = left.filter((x) => x !== e);
    }
    let rendered = chosen.map((e) => e.text.trim());
    if (min !== undefined && max !== undefined) {
      const lo = Math.max(0.1, Math.min(Number(min), Number(max)));
      const hi = Math.min(3, Math.max(Number(min), Number(max)));
      const st = Math.min(1, Math.max(0.01, Number(step || 0.05)));
      rendered = rendered.map((t) => weightTags(t, lo, hi, st));
    }
    const value = rendered.join(', ');
    picks.push({ source, pool: name, text: value });
    return value;
  });
  return { text: out, picks };
}

export function mergeKey(chip) {
  if (chip.kind === 'random' || chip.kind === 'text') return chip.kind + '|' + chip.text.trim();
  return normTag(chip.text) + '|' + Math.round(chip.weight * 100);
}

/** Adds new chips, keeping tags before any literal "Text:" block. */
export function mergePrompt(existing, addition) {
  const source = String(existing || '');
  const have = new Set(parseChips(source).map(mergeKey));
  const freshTags = [];
  const freshText = [];
  for (const c of parseChips(addition)) {
    const k = mergeKey(c);
    if (have.has(k)) continue;
    have.add(k);
    if (c.kind === 'text') freshText.push(c.raw);
    else freshTags.push(c.raw);
  }
  const textAt = findTextBlockStart(source);
  const head = (textAt < 0 ? source : source.slice(0, textAt)).trim().replace(/[,，]\s*$/, '');
  const text = textAt < 0 ? '' : source.slice(textAt).trim();
  return [head, ...freshTags, text, ...freshText].filter(Boolean).join(', ');
}

// ---------- duplicate tags ----------
/** What two tags must share to count as the same: case, "_" and brackets do not matter. */
export function dupeKey(chip) {
  if (!chip || chip.kind !== 'tag') return null;
  const k = String(chip.text || '')
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/^[\s{}[\]()]+|[\s{}[\]()]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return k || null;
}

/**
 * Later copies of a tag in one box: Map(index → { of: index of the first copy, removable }).
 * A copy with a different weight is only marked, never removed.
 */
export function findDuplicates(chips) {
  const first = new Map();
  const out = new Map();
  chips.forEach((c, i) => {
    const k = dupeKey(c);
    if (!k) return;
    if (!first.has(k)) return first.set(k, i);
    const of = first.get(k);
    out.set(i, { of, removable: Math.abs((c.weight ?? 1) - (chips[of].weight ?? 1)) < 0.001 });
  });
  return out;
}

/** Drops the removable copies. Returns { chips, removed, kept } (kept: copies left because their weight differs). */
export function removeDuplicates(chips) {
  const d = findDuplicates(chips);
  const out = chips.filter((_, i) => !d.get(i)?.removable);
  return { chips: out, removed: chips.length - out.length, kept: [...d.values()].filter((x) => !x.removable).length };
}
