// Blurring sensitive pictures (display only: saving, sharing and backups use the real file).
// The word list and the matching rule follow NovelAI Prompt Studio's src/shared/nsfw.ts (GPL-3.0).
import { state, emit } from './store.js';
import { parseChips } from './prompt.js';

export const DEFAULT_NSFW_TAGS = (
  'nsfw, explicit, rating:explicit, questionable, rating:questionable, ' +
  'nude, completely nude, nudity, naked, topless, bottomless, nipples, areola, areolae, ' +
  'pussy, vagina, penis, testicles, anus, sex, vaginal, anal, oral, fellatio, cunnilingus, ' +
  'paizuri, handjob, masturbation, cum, cum in pussy, ejaculation, pubic hair, uncensored, censored'
).split(', ');

export const normalizeNsfwWord = (v) =>
  String(v || '')
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/^[\s[\]{}()]+|[\s[\]{}()]+$/g, '')
    .replace(/\s*:\s*/g, ':')
    .replace(/\s+/g, ' ')
    .trim();

export const nsfwWords = () => state.settings.nsfwWords || DEFAULT_NSFW_TAGS;

let vocabKey = '';
let vocab = new Set();
const cache = new Map();
function vocabulary() {
  const words = nsfwWords();
  const key = words.join('|');
  if (key !== vocabKey) {
    vocabKey = key;
    vocab = new Set(words.map(normalizeNsfwWord).filter(Boolean));
    cache.clear();
  }
  return vocab;
}

/** The first sensitive word in the picture's positive prompts (tags with a positive weight), or null. */
export function nsfwHit(rec) {
  const words = vocabulary();
  if (!words.size || !rec) return null;
  const key = rec.id + '|' + (rec.prompt || '').length + '|' + (rec.characters || []).length;
  if (cache.has(key)) return cache.get(key);
  let hit = null;
  outer: for (const raw of [rec.prompt, ...(rec.characters || [])]) {
    for (const chip of parseChips(raw || '')) {
      if (!(chip.weight > 0) || chip.kind === 'random') continue;
      for (const part of String(chip.text).split(/[,，]/)) {
        const w = normalizeNsfwWord(part);
        if (words.has(w)) {
          hit = w;
          break outer;
        }
      }
    }
  }
  cache.set(key, hit);
  return hit;
}

/** Marked by hand (rec.nsfw true/false) or judged from the prompt. */
export const isNsfw = (rec) => (typeof rec?.nsfw === 'boolean' ? rec.nsfw : !!nsfwHit(rec));

let revealAll = false;
const revealed = new Set();
export const revealingAll = () => revealAll;
export function setRevealAll(v) {
  revealAll = v;
  emit('blur');
}
export function revealOne(id) {
  revealed.add(id);
  emit('blur');
}

export function shouldBlur(rec) {
  const s = state.settings;
  if (!s.nsfwBlur || revealAll || !rec || revealed.has(rec.id)) return false;
  return s.nsfwMode === 'all' || isNsfw(rec);
}
