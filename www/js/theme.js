// Themes: preset colour schemes, a custom background colour, an accent colour and a background picture.
import * as db from './db.js';
import { state, on } from './store.js';
import { setBarColor } from './native.js';
import { makeThumb } from './nai.js';

export const THEMES = [
  { id: 'dark', name: '深色', bg: '#121214', accent: '#e8693f', dark: true },
  { id: 'light', name: '浅色', bg: '#f5f4f0', accent: '#d4541f', dark: false },
  { id: 'auto', name: '跟随系统' },
  { id: 'black', name: '纯黑', bg: '#000000', accent: '#e8693f', dark: true },
  { id: 'navy', name: '午夜蓝', bg: '#0e1524', accent: '#5b9cff', dark: true },
  { id: 'forest', name: '墨绿', bg: '#0e1915', accent: '#45c08a', dark: true },
  { id: 'violet', name: '紫夜', bg: '#16111f', accent: '#b48cf2', dark: true },
  { id: 'sakura', name: '樱花', bg: '#fbf0f2', accent: '#e0598a', dark: false },
  { id: 'mint', name: '薄荷', bg: '#ecf6f1', accent: '#23966b', dark: false },
  { id: 'latte', name: '奶咖', bg: '#f3ebe0', accent: '#a5652f', dark: false },
  { id: 'sky', name: '晴空', bg: '#edf3fb', accent: '#2f72d6', dark: false },
  { id: 'custom', name: '自定义' },
];

export const ACCENTS = ['#e8693f', '#e0598a', '#b48cf2', '#5b9cff', '#2fb3c9', '#45c08a', '#e3b341', '#ef5b5b'];

export const DEFAULT_CUSTOM_BG = '#1e1b2e';

// ---------- colour helpers ----------
export function parseHex(hex) {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  let s = m[1];
  if (s.length === 3) s = [...s].map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16));
}
export const toHex = (rgb) => '#' + rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('');
export const normalizeHex = (hex) => {
  const rgb = parseHex(hex);
  return rgb ? toHex(rgb) : null;
};
const mix = (a, b, t) => {
  const x = parseHex(a);
  const y = parseHex(b);
  return toHex(x.map((v, i) => v + (y[i] - v) * t));
};
const rgba = (hex, alpha) => `rgba(${parseHex(hex).join(', ')}, ${alpha})`;
export function luminance(hex) {
  const [r, g, b] = parseHex(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
export const isDark = (hex) => luminance(hex) < 0.22;

export function hexToHsl(hex) {
  const [r, g, b] = parseHex(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let hue = 0;
  let sat = 0;
  if (max !== min) {
    const d = max - min;
    sat = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    hue = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    hue *= 60;
  }
  return [Math.round(hue), Math.round(sat * 100), Math.round(l * 100)];
}
export function hslToHex(hue, sat, light) {
  const s = sat / 100;
  const l = light / 100;
  const k = (n) => (n + hue / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  return toHex([f(0) * 255, f(8) * 255, f(4) * 255]);
}

// ---------- palette ----------
/** The colours in effect for the given settings. */
export function palette(s = state.settings) {
  let base = THEMES.find((t) => t.id === s.theme) || THEMES[0];
  if (base.id === 'auto') base = window.matchMedia('(prefers-color-scheme: dark)').matches ? THEMES[0] : THEMES[1];
  let bg = base.bg;
  let dark = base.dark;
  let accent = base.accent;
  if (base.id === 'custom') {
    bg = normalizeHex(s.customBg) || DEFAULT_CUSTOM_BG;
    dark = isDark(bg);
    accent = dark ? '#e8693f' : '#d4541f';
  }
  const own = normalizeHex(s.accent);
  if (own) accent = own;
  return { id: base.id, bg, dark, accent, ownAccent: !!own };
}

const VAR_NAMES = ['--bg', '--surface', '--surface-2', '--surface-3', '--line', '--text', '--muted', '--faint', '--accent', '--accent-2', '--accent-soft', '--on-accent', '--glass', '--glass-bar', '--bg-dim', '--shadow'];

export function themeVars({ bg, dark, accent }) {
  const text = dark ? '#ececf1' : '#1d1c1a';
  const surface = dark ? mix(bg, '#ffffff', 0.05) : mix(bg, '#ffffff', 0.75);
  return {
    '--bg': bg,
    '--surface': surface,
    '--surface-2': dark ? mix(bg, '#ffffff', 0.08) : mix(bg, '#000000', 0.025),
    '--surface-3': dark ? mix(bg, '#ffffff', 0.12) : mix(bg, '#000000', 0.06),
    '--line': dark ? mix(bg, '#ffffff', 0.13) : mix(bg, '#000000', 0.08),
    '--text': text,
    '--muted': mix(text, bg, 0.36),
    '--faint': mix(text, bg, 0.55),
    '--accent': accent,
    '--accent-2': mix(accent, '#ffffff', 0.2),
    '--accent-soft': rgba(accent, dark ? 0.16 : 0.12),
    '--on-accent': luminance(accent) > 0.5 ? '#1d1c1a' : '#ffffff',
    '--glass': rgba(surface, dark ? 0.78 : 0.82),
    '--glass-bar': rgba(bg, 0.84),
    '--shadow': dark ? '0 10px 30px rgba(0, 0, 0, 0.35)' : '0 10px 30px rgba(40, 30, 20, 0.12)',
  };
}

// ---------- background picture ----------
const BG_KEY = 'theme_bg';
let bgUrl = '';
let bgThumbUrl = '';
let bgThumbPending = null;
let bgLayer = null;

function revokeBgUrls({ thumbOnly = false } = {}) {
  bgThumbPending = null;
  if (!thumbOnly && bgUrl) {
    URL.revokeObjectURL(bgUrl);
    bgUrl = '';
  }
  if (bgThumbUrl) {
    URL.revokeObjectURL(bgThumbUrl);
    bgThumbUrl = '';
  }
}

on('memory:trim', () => revokeBgUrls({ thumbOnly: true }));

function layer() {
  if (bgLayer) return bgLayer;
  bgLayer = document.createElement('div');
  bgLayer.id = 'bg-layer';
  bgLayer.innerHTML = '<div class="bg-img"></div><div class="bg-dim"></div>';
  document.body.prepend(bgLayer);
  return bgLayer;
}

/** Stores a picture (shrunk to at most 2000 px on the long edge) as the background. */
export async function setBackgroundImage(file) {
  let bmp, c;
  let blob;
  try {
    bmp = await createImageBitmap(file);
    const scale = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
    c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(bmp.width * scale));
    c.height = Math.max(1, Math.round(bmp.height * scale));
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const webp = await new Promise((r) => c.toBlob(r, 'image/webp', 0.84));
    blob = webp?.type === 'image/webp' ? webp : await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.86));
  } finally {
    bmp?.close?.();
    if (c) c.width = c.height = 0;
  }
  const { thumb } = await makeThumb(blob, 240);
  await db.put('blobs', { id: BG_KEY, png: blob, thumb });
  revokeBgUrls();
}

export async function clearBackgroundImage() {
  await db.del('blobs', BG_KEY);
  revokeBgUrls();
}

export async function backgroundThumbUrl() {
  if (bgThumbUrl) return bgThumbUrl;
  if (bgThumbPending) return bgThumbPending;
  const pending = db.get('blobs', BG_KEY).then((row) => {
    if (!row || bgThumbPending !== pending) return '';
    bgThumbUrl = URL.createObjectURL(row.thumb || row.png);
    return bgThumbUrl;
  }).finally(() => {
    if (bgThumbPending === pending) bgThumbPending = null;
  });
  bgThumbPending = pending;
  return pending;
}

// ---------- apply ----------
let applying = 0;
/** Applies the theme. `preview` overrides settings without saving (used while editing a colour). */
export async function applyTheme(preview = null) {
  const s = { ...state.settings, ...(preview || {}) };
  const p = palette(s);
  const root = document.documentElement;
  root.dataset.theme = p.dark ? 'dark' : 'light';
  const plain = (p.id === 'dark' || p.id === 'light') && !p.ownAccent && !s.bgImage;
  const vars = themeVars(p);
  for (const name of VAR_NAMES) {
    if (plain && name !== '--on-accent') root.style.removeProperty(name);
    else if (vars[name] !== undefined) root.style.setProperty(name, vars[name]);
  }
  root.style.setProperty('--on-accent', vars['--on-accent']);
  root.style.colorScheme = p.dark ? 'dark' : 'light';
  setBarColor(p.bg);

  const ticket = ++applying;
  if (s.bgImage) {
    if (!bgUrl) {
      const row = await db.get('blobs', BG_KEY);
      if (ticket !== applying) return;
      if (row) bgUrl = URL.createObjectURL(row.png);
    }
    if (bgUrl) {
      const el = layer();
      const blur = Math.max(0, Math.min(30, Number(s.bgBlur) || 0));
      Object.assign(el.firstChild.style, { backgroundImage: `url("${bgUrl}")`, filter: blur ? `blur(${blur}px)` : '', inset: blur ? `-${blur * 2}px` : '0' });
      el.lastChild.style.opacity = String(Math.max(0, Math.min(0.95, s.bgDim ?? 0.55)));
      root.classList.add('has-bg');
      return;
    }
  }
  root.classList.remove('has-bg');
}
