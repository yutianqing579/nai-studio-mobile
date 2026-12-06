import { h, icon, handleBack, toast } from './ui.js';
import * as store from './store.js';
import { state, on, emit } from './store.js';
import * as dict from './dict.js';
import { workbenchView, loadImageBytes } from './workbench.js';
import { libraryView } from './library.js';
import { dictView } from './dictview.js';
import { materialsView } from './materials.js';
import { settingsView } from './settings.js';
import { base64ToBytes } from './native.js';
import { applyTheme } from './theme.js';
import { scheduleMaintenance } from './storage.js';
import * as danbooru from './danbooru.js';

const TABS = [
  ['workbench', '工作台', 'ri-quill-pen-line', 'ri-quill-pen-fill'],
  ['library', '图库', 'ri-gallery-line', 'ri-gallery-fill'],
  ['dictionary', '词典', 'ri-translate-2', 'ri-translate-2'],
  ['materials', '素材', 'ri-bookmark-3-line', 'ri-bookmark-3-fill'],
  ['settings', '设置', 'ri-settings-3-line', 'ri-settings-3-fill'],
];

let current = 'workbench';
const views = {};


function goto(name) {
  if (!views[name]) return;
  current = name;
  for (const [k, v] of Object.entries(views)) v.el.classList.toggle('active', k === name);
  document.querySelectorAll('.nav-item').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    const tab = TABS.find((t) => t[0] === b.dataset.tab);
    b.querySelector('i').className = on ? tab[3] : tab[2];
  });
  views[name].onShow?.();
}

async function boot() {
  try {
    await store.init();
    await danbooru.ready().catch(() => {});
  } catch (e) {
    document.body.textContent = '无法打开本地数据库：' + e.message;
    return;
  }
  applyTheme();
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme());
  on('settings', () => applyTheme());
  dict.load().then(() => emit('settings', state.settings)).catch(() => toast('词典加载失败', 'error'));

  const app = document.getElementById('app');
  app.replaceChildren();
  const ctx = { goto };
  views.workbench = workbenchView(ctx);
  views.library = libraryView(ctx);
  views.dictionary = dictView(ctx);
  views.materials = materialsView(ctx);
  views.settings = settingsView(ctx);
  const main = h('main.views', {}, Object.values(views).map((v) => v.el));
  const nav = h(
    'nav.bottom-nav',
    {},
    TABS.map(([id, label, ic]) =>
      h('button.nav-item', { type: 'button', 'data-tab': id, onclick: () => goto(id) }, icon(ic), h('span', {}, label)),
    ),
  );
  app.append(main, nav);
  goto('workbench');

  on('navigate', goto);
  on('use-reference', ({ kind, blob }) => views.workbench.addReference(kind, blob));
  // storage upkeep: once after start-up, and some time after each finished generation
  scheduleMaintenance(8000);
  on('generated', () => scheduleMaintenance(60000));
  on('memory:trim', () => dict.releaseCaches());

  window.__onBack = () => {
    if (handleBack()) return true;
    if (current !== 'workbench') {
      goto('workbench');
      return true;
    }
    return false;
  };
  window.__onSharedImage = (b64) => {
    try {
      loadImageBytes(base64ToBytes(b64), '分享的图片');
    } catch (e) {
      toast('无法读取分享的图片', 'error');
    }
  };
  for (const d of window.__sharedQueue?.splice(0) || []) window.__onSharedImage(d);
  // keyboard: hide bottom nav while typing so the editor has room
  const vv = window.visualViewport;
  if (vv) {
    const base = window.innerHeight;
    vv.addEventListener('resize', () => document.body.classList.toggle('kb', vv.height < base * 0.75));
  }
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  if (state.settings.token && state.settings.connection === 'official') store.refreshSubscription().catch(() => {});
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') window.__onBack();
  });
}

boot();
