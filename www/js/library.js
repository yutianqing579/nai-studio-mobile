// Image library: grid, search, filters, collections, details and actions.
import { h, icon, iconBtn, btn, sheet, toast, choose, confirmDialog, promptDialog, pushBack, timeText, masonry, slider, longPress, afterPress, fill } from './ui.js';
import * as store from './store.js';
import { state, on, emit, saveSettings } from './store.js';
import { MODELS, DIRECTOR_TOOLS, EMOTIONS } from './models.js';
import * as dict from './dict.js';
import { saveImage, share, copyText, pickFiles } from './native.js';
import { toPngBytes, searchTagsFromText } from './png.js';
import * as nai from './nai.js';
import { normTag } from './prompt.js';
import { openInpaint } from './inpaint.js';
import { openOutpaint } from './outpaint.js';
import { openEnhance } from './enhance.js';
import { savePackDialog } from './packs.js';
import { asPngBlob, isCompressed } from './storage.js';
import { shouldBlur, revealingAll, setRevealAll, revealOne, nsfwHit } from './nsfw.js';
import { imageVibeRefs } from './vibes.js';

const PAGE = 60;
let searchCache = new WeakMap();
on('memory:trim', () => {
  searchCache = new WeakMap();
});

function searchEntry(img) {
  const key = `${img.prompt || ''}\0${(img.characters || []).join('\0')}\0${img.name || ''}`;
  let entry = searchCache.get(img);
  if (!entry || entry.key !== key) {
    entry = {
      key,
      hay: (img.prompt + ' ' + (img.characters || []).join(' ') + ' ' + (img.name || '')).toLowerCase(),
      tags: Array.isArray(img.tags) ? img.tags : null,
    };
    searchCache.set(img, entry);
  }
  return entry;
}

function imageTags(img, entry) {
  if (!entry.tags) entry.tags = searchTagsFromText(img.prompt, ...(img.characters || []));
  return entry.tags;
}

function matches(img, filter) {
  if (filter.view === 'trash') {
    if (!img.trashed) return false;
  } else if (img.trashed) return false;
  if (filter.view === 'favorite' && !img.favorite) return false;
  if (filter.view?.startsWith('col_') && !img.collections?.includes(filter.view)) return false;
  if (filter.model && img.model !== filter.model) return false;
  if (filter.source === 'generated' && img.source === 'import') return false;
  if (filter.source === 'import' && img.source !== 'import') return false;
  const q = filter.query.trim();
  if (!q) return true;
  const entry = searchEntry(img);
  const terms = q.split(/\s+/).filter(Boolean);
  return terms.every((term) => {
    const t = term.toLowerCase();
    if (entry.hay.includes(t) || entry.hay.includes(t.replace(/_/g, ' '))) return true;
    const tags = imageTags(img, entry);
    if (/[㐀-鿿]/.test(term)) {
      const cache = filter._cn || (filter._cn = new Map());
      if (!cache.has(term)) cache.set(term, new Set(dict.tagsForChinese(term)));
      const set = cache.get(term);
      return tags.some((tag) => set.has(tag));
    }
    return tags.some((tag) => tag.includes(normTag(term)));
  });
}

export function libraryView() {
  const el = h('div.view.library');
  const filter = { query: '', view: 'all', model: '', source: '' };
  const sortOrder = () => (state.settings.librarySort === 'old' ? 'old' : 'new');
  let shown = PAGE;
  let selecting = false;
  const selected = new Set();

  const search = h('input.input.search', { type: 'search', placeholder: '搜索提示词、中文译文…', enterkeyhint: 'search' });
  const header = h('header.topbar.lib-top');
  const chipsRow = h('div.filter-row');
  const grid = h('div.grid');
  const wall = masonry(grid);
  const status = h('div.lib-status');
  const more = h('div.load-more');
  const selBar = h('div.sel-bar');
  el.append(header, chipsRow, h('div.scroll', {}, status, grid, more, h('div.bottom-space')), selBar);

  let t;
  search.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      filter.query = search.value;
      filter._cn = null;
      shown = PAGE;
      renderGrid();
    }, 250);
  });

  function renderHeader() {
    fill(
      header,
      h('div.search-wrap', {}, icon('ri-search-line'), search),
      iconBtn('ri-filter-3-line', filterMenu, { title: '筛选', cls: filter.model || filter.source ? 'on' : '' }),
      iconBtn('ri-upload-2-line', importImages, { title: '导入图片' }),
      state.settings.nsfwBlur
        ? iconBtn(revealingAll() ? 'ri-eye-line' : 'ri-eye-off-line', () => setRevealAll(!revealingAll()), { title: revealingAll() ? '恢复模糊' : '暂时显示全部', cls: revealingAll() ? 'on' : '' })
        : null,
      iconBtn(selecting ? 'ri-close-line' : 'ri-checkbox-multiple-line', () => setSelecting(!selecting), { title: '多选' }),
    );
  }

  function renderChips() {
    const views = [
      ['all', '全部'],
      ['favorite', '收藏'],
      ...state.collections.map((c) => [c.id, c.name]),
      ['trash', '回收站'],
    ];
    chipsRow.replaceChildren(
      ...views.map(([v, label]) =>
        h('button.filter-chip' + (filter.view === v ? '.active' : ''), {
          type: 'button',
          onclick: () => {
            filter.view = v;
            shown = PAGE;
            renderChips();
            renderGrid();
          },
        }, v === 'favorite' ? icon('ri-heart-3-fill') : v === 'trash' ? icon('ri-delete-bin-line') : v.startsWith('col_') ? icon('ri-folder-3-line') : null, label),
      ),
      h('button.filter-chip.add', { type: 'button', onclick: collectionsMenu }, icon('ri-folder-add-line'), '收藏集'),
    );
  }

  async function filterMenu() {
    const v = await choose('筛选', [
      { value: 'model', label: '模型', hint: filter.model ? MODELS[filter.model]?.name : '全部', icon: 'ri-cpu-line' },
      { value: 'source', label: '来源', hint: { '': '全部', generated: '本机生成', import: '导入' }[filter.source], icon: 'ri-git-branch-line' },
      { value: 'sort', label: '排序', hint: sortOrder() === 'old' ? '最早的在前' : '最新的在前', icon: 'ri-sort-desc' },
      { value: 'reset', label: '清除筛选', icon: 'ri-refresh-line' },
    ]);
    if (v === 'model') {
      const m = await choose('模型', [{ value: '', label: '全部' }, ...Object.entries(MODELS).map(([id, c]) => ({ value: id, label: c.name }))], filter.model);
      if (m !== undefined) filter.model = m;
    } else if (v === 'source') {
      const s = await choose('来源', [{ value: '', label: '全部' }, { value: 'generated', label: '本机生成' }, { value: 'import', label: '导入' }], filter.source);
      if (s !== undefined) filter.source = s;
    } else if (v === 'sort') {
      const o = await choose('排序', [
        { value: 'new', label: '最新的在前', hint: '新图排在左上角，往右、往下越来越早', icon: 'ri-sort-desc' },
        { value: 'old', label: '最早的在前', hint: '最早的图排在左上角', icon: 'ri-sort-asc' },
      ], sortOrder());
      if (!o) return;
      await saveSettings({ librarySort: o });
    } else if (v === 'reset') {
      filter.model = '';
      filter.source = '';
    } else return;
    shown = PAGE;
    renderHeader();
    renderGrid();
  }

  async function collectionsMenu() {
    const v = await choose('收藏集', [
      { value: 'new', label: '新建收藏集', icon: 'ri-folder-add-line' },
      ...state.collections.map((c) => ({ value: c.id, label: c.name, hint: `${state.images.filter((i) => !i.trashed && i.collections?.includes(c.id)).length} 张`, icon: 'ri-folder-3-line' })),
    ]);
    if (v === 'new') {
      const name = await promptDialog('收藏集名称', '');
      if (name?.trim()) await store.addCollection(name.trim());
    } else if (v) {
      const c = state.collections.find((x) => x.id === v);
      const a = await choose(c.name, [
        { value: 'rename', label: '改名', icon: 'ri-edit-line' },
        { value: 'delete', label: '删除收藏集（图片不删）', icon: 'ri-delete-bin-line' },
      ]);
      if (a === 'rename') {
        const name = await promptDialog('收藏集名称', c.name);
        if (name?.trim()) await store.renameCollection(c.id, name.trim());
      } else if (a === 'delete') {
        if (await confirmDialog(`删除收藏集「${c.name}」？图片会保留。`, { danger: true, ok: '删除' })) {
          if (filter.view === c.id) filter.view = 'all';
          await store.removeCollection(c.id);
        }
      }
    }
  }

  function paintTileSelection(tile) {
    const checked = selecting && selected.has(tile.dataset.id);
    tile.classList.toggle('selected', checked);
    const mark = tile.querySelector('.tile-check');
    if (!selecting) {
      mark?.remove();
      return;
    }
    const name = checked ? 'ri-checkbox-circle-fill' : 'ri-checkbox-blank-circle-line';
    if (mark) mark.firstElementChild.className = name;
    else tile.append(h('span.tile-check', {}, icon(name)));
  }

  function setSelecting(v, firstId) {
    selecting = v;
    selected.clear();
    if (v && firstId !== undefined) selected.add(firstId);
    renderHeader();
    grid.querySelectorAll('.tile').forEach(paintTileSelection);
    renderSelBar();
  }

  function currentTile(id) {
    return grid.querySelector(`.tile[data-id="${CSS.escape(id)}"]`);
  }

  function toggleTile(id) {
    const tile = currentTile(id);
    if (!tile) return false;
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    paintTileSelection(tile);
    renderSelBar();
  }

  let releaseBack = null;
  function renderSelBar() {
    releaseBack?.();
    releaseBack = null;
    if (!selecting) {
      selBar.className = 'sel-bar';
      selBar.replaceChildren();
      return;
    }
    releaseBack = pushBack(() => setSelecting(false));
    const ids = [...selected];
    const trash = filter.view === 'trash';
    selBar.className = 'sel-bar show';
    selBar.replaceChildren(
      h('span.sel-count', {}, `已选 ${ids.length}`),
      h('div.spacer'),
      ...(trash
        ? [
            btn('恢复', async () => {
              await store.updateImages(ids, { trashed: false });
              setSelecting(false);
            }, { iconName: 'ri-arrow-go-back-line', cls: 'ghost small', disabled: !ids.length }),
            btn('彻底删除', async () => {
              if (!(await confirmDialog(`彻底删除 ${ids.length} 张图？不能恢复。`, { danger: true, ok: '删除' }))) return;
              await store.deleteForever(ids);
              setSelecting(false);
            }, { iconName: 'ri-delete-bin-2-line', cls: 'danger small', disabled: !ids.length }),
          ]
        : [
            iconBtn('ri-heart-3-line', async () => {
              if (!ids.length) return;
              await store.updateImages(ids, { favorite: true });
              toast('已收藏');
            }, { title: '收藏' }),
            iconBtn('ri-folder-add-line', () => addToCollection(ids), { title: '加入收藏集' }),
            iconBtn('ri-download-2-line', () => saveMany(ids), { title: '保存到相册' }),
            iconBtn('ri-delete-bin-line', async () => {
              if (!ids.length) return;
              await store.updateImages(ids, { trashed: true });
              toast(`已移入回收站：${ids.length} 张`);
              setSelecting(false);
            }, { title: '删除' }),
          ]),
    );
  }

  async function saveMany(ids) {
    if (!ids.length) return;
    let ok = 0;
    for (const id of ids) {
      const bytes = await store.pngBytes(id);
      const r = await saveImage(fileName(store.imageById(id)), bytes);
      if (r === 'permission') return toast('请允许存储权限后再试');
      if (r === 'ok') ok++;
    }
    toast(`已保存 ${ok} 张到相册`);
  }

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      const img = e.target;
      io.unobserve(img);
      store.thumbUrl(img.dataset.id).then((u) => (img.src = u));
    }
  }, { rootMargin: '400px' });

  const moreIo = new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting) && more.dataset.more === '1') {
      shown += PAGE;
      renderGrid(true);
    }
  }, { rootMargin: '600px' });
  moreIo.observe(more);

  let list = [];
  function renderGrid(append = false) {
    list = state.images.filter((i) => matches(i, filter)).sort((a, b) => b.createdAt - a.createdAt);
    if (sortOrder() === 'old') list.reverse();
    const total = state.images.filter((i) => !i.trashed).length;
    status.textContent =
      filter.view === 'trash'
        ? list.length ? `回收站 ${list.length} 张 · 长按或多选可以彻底删除` : '回收站是空的'
        : filter.query || filter.model || filter.source
          ? `找到 ${list.length} 张`
          : total
            ? `${list.length} 张`
            : '';
    const empty = !list.length && !filter.query && filter.view === 'all';
    if (!append || empty) grid.querySelectorAll('.tile img').forEach((img) => io.unobserve(img));
    if (empty) {
      wall.message(
        h('div.empty', {}, icon('ri-gallery-line'), h('div', {}, '图库还是空的'), h('div.help', {}, '生成的图会自动存到这里，也可以导入 NovelAI 的 PNG 原图读出提示词。'), btn('导入图片', importImages, { iconName: 'ri-upload-2-line', cls: 'ghost' })),
      );
      more.dataset.more = '0';
      return;
    }
    const start = append ? wall.count : 0;
    if (!append) wall.clear();
    list.slice(start, shown).forEach((img, k) => {
      const el = card(img);
      el.dataset.order = String(start + k);
      wall.add(el, (img.height || 1) / (img.width || 1));
    });
    more.dataset.more = shown < list.length ? '1' : '0';
  }

  function card(img) {
    const im = h('img', { alt: '', 'data-id': img.id, draggable: false, decoding: 'async' }); // otherwise WebView's long press drags the picture
    io.observe(im);
    const el = h(
      'button.tile' + (shouldBlur(img) ? '.blurred' : ''),
      { type: 'button', 'data-id': img.id, style: { aspectRatio: `${img.width || 1} / ${img.height || 1}` } },
      im,
      shouldBlur(img) ? h('span.tile-blur', {}, icon('ri-eye-off-line')) : null,
      img.favorite ? h('span.tile-fav', {}, icon('ri-heart-3-fill')) : null,
      !img.hasMeta ? h('span.tile-badge', {}, '无信息') : null,
    );
    if (selecting) paintTileSelection(el);
    // long press: start picking with this image (or flip it when already picking)
    longPress(el, {
      onLong: () => {
        if (selecting) return toggleTile(img.id);
        if (!currentTile(img.id)) return false;
        setSelecting(true, img.id);
      },
    });
    el.addEventListener('click', () => {
      if (selecting) toggleTile(img.id);
      else openDetail(img.id, list.map((x) => x.id));
    });
    return el;
  }

  // A non-drag long press finishes before the pointer is released.
  let tilePointer = null;
  const pendingRedraws = new Set();
  function flushRedraws() {
    if (tilePointer !== null) return;
    const redraws = [...pendingRedraws];
    pendingRedraws.clear();
    redraws.forEach((redraw) => redraw());
  }
  function finishTilePress() {
    tilePointer = null;
    // Let the release and its click finish on the same tile.
    if (pendingRedraws.size) setTimeout(() => afterPress(flushRedraws), 0);
  }
  window.addEventListener('pointerdown', (e) => {
    if (e.isPrimary === false) return;
    const tile = e.target instanceof Element && e.target.closest('.tile');
    if (e.button === 0 && tile && grid.contains(tile)) tilePointer = e.pointerId;
    else finishTilePress();
  }, true);
  for (const event of ['pointerup', 'pointercancel']) {
    window.addEventListener(event, (e) => {
      if (e.pointerId === tilePointer) finishTilePress();
    }, true);
  }
  window.addEventListener('blur', finishTilePress);
  window.addEventListener('pagehide', finishTilePress);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) finishTilePress();
  });

  function onRedraw(event, redraw) {
    on(event, () => {
      pendingRedraws.add(redraw);
      afterPress(flushRedraws);
    });
  }
  onRedraw('library', renderGrid);
  onRedraw('blur', () => {
    renderHeader();
    renderGrid();
  });
  let blurSeen = `${state.settings.nsfwBlur}|${state.settings.nsfwMode}|${(state.settings.nsfwWords || []).join()}`;
  onRedraw('settings', () => {
    const now = `${state.settings.nsfwBlur}|${state.settings.nsfwMode}|${(state.settings.nsfwWords || []).join()}`;
    if (now === blurSeen) return;
    blurSeen = now;
    renderHeader();
    renderGrid();
  });
  onRedraw('collections', () => {
    renderChips();
    renderGrid();
  });

  renderHeader();
  renderChips();
  renderGrid();
  return { el, onShow: () => renderGrid() };
}

export async function importImages() {
  const files = await pickFiles({ accept: 'image/png,image/webp,image/*', multiple: true });
  if (!files.length) return;
  let ok = 0;
  let noMeta = 0;
  toast(`正在导入 ${files.length} 张…`);
  for (const f of files) {
    try {
      // WebP and other formats are kept as PNG with their alpha intact, so hidden NovelAI info is read too
      const bytes = await toPngBytes(new Uint8Array(await f.arrayBuffer()));
      const rec = await store.addImage(bytes, { source: 'import', name: f.name.replace(/\.\w+$/, '') });
      if (!rec.hasMeta) noMeta++;
      ok++;
    } catch (e) {
      console.error(e);
    }
  }
  toast(`导入了 ${ok} 张${noMeta ? `，其中 ${noMeta} 张没有生成信息` : ''}`);
}

async function addToCollection(ids) {
  if (!ids.length) return;
  const v = await choose('加入收藏集', [
    { value: 'new', label: '新建收藏集…', icon: 'ri-folder-add-line' },
    ...state.collections.map((c) => ({ value: c.id, label: c.name, icon: 'ri-folder-3-line' })),
  ]);
  let id = v;
  if (v === 'new') {
    const name = await promptDialog('收藏集名称', '');
    if (!name?.trim()) return;
    id = (await store.addCollection(name.trim())).id;
  }
  if (!id) return;
  await store.updateImages(ids, (img) => ({ collections: [...new Set([...(img.collections || []), id])] }));
  toast('已加入收藏集');
}

const fmtSize = (n) => (!n ? '—' : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`);

export function fileName(img) {
  const base = (img?.name || `nai-${img?.seed ?? ''}`).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'nai';
  return `${base}-${img?.id?.slice(-6) || Date.now()}.png`;
}

// ---------- detail ----------

function translateLine(text) {
  if (!text) return null;
  const parts = text.split(/[,，]/).map((p) => p.trim()).filter(Boolean);
  return h(
    'div.tr-tags',
    {},
    parts.map((p) => {
      const core = p.replace(/^-?\d*\.?\d+::|::$/g, '').replace(/^[{[]+|[}\]]+$/g, '');
      const cn = dict.translate(core);
      return h('span.tr-tag', {}, h('span', {}, p), cn ? h('small', {}, cn) : null);
    }),
  );
}

export async function openDetail(id, ids = null) {
  let rec = store.imageById(id);
  if (!rec) return;
  const order = ids || state.images.filter((i) => !!i.trashed === !!rec.trashed).map((i) => i.id);
  const layer = h('div.detail-layer');
  const body = h('div.detail');
  layer.append(body);
  document.body.append(layer);
  requestAnimationFrame(() => layer.classList.add('open'));
  let url = '';
  let renderSeq = 0;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    renderSeq++;
    release();
    off();
    layer.classList.remove('open');
    setTimeout(() => {
      layer.querySelector('.detail-img')?.removeAttribute('src');
      layer.remove();
      if (url) {
        URL.revokeObjectURL(url);
        url = '';
      }
    }, 220);
  };
  const release = pushBack(close);
  const offLib = on('library', () => {
    rec = store.imageById(rec.id);
    if (!rec) close();
    else render();
  });
  const offBlur = on('blur', () => render());
  const off = () => {
    offLib();
    offBlur();
  };

  async function render() {
    const ticket = ++renderSeq;
    const nextUrl = await store.fullUrl(rec.id);
    if (closed || ticket !== renderSeq) {
      if (nextUrl) URL.revokeObjectURL(nextUrl);
      return;
    }
    const prevUrl = url;
    url = nextUrl;
    if (prevUrl) URL.revokeObjectURL(prevUrl);
    const idx = order.indexOf(rec.id);
    const go = (d) => {
      const next = order[idx + d];
      if (next && store.imageById(next)) {
        rec = store.imageById(next);
        render();
      }
    };
    const img = h('img.detail-img', { src: url, alt: '', decoding: 'async' });
    const blurred = shouldBlur(rec);
    const imgWrap = h(
      'div.detail-img-wrap' + (blurred ? '.blurred' : ''),
      { style: { aspectRatio: `${rec.width} / ${rec.height}` } },
      img,
      blurred ? h('div.blur-cover', {}, icon('ri-eye-off-line'), h('span', {}, '点一下显示')) : null,
    );
    imgWrap.addEventListener('click', () => (shouldBlur(rec) ? revealOne(rec.id) : openViewer(url)));
    let sx = 0;
    let sy = 0;
    imgWrap.addEventListener('touchstart', (e) => {
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
    }, { passive: true });
    imgWrap.addEventListener('touchend', (e) => {
      const dx = e.changedTouches[0].clientX - sx;
      const dy = e.changedTouches[0].clientY - sy;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) go(dx < 0 ? 1 : -1);
    });
    const params = [
      ['模型', MODELS[rec.model]?.name ? MODELS[rec.model].name + (rec.medium ? ' · Medium' : '') : rec.model || '未知'],
      ['尺寸', `${rec.width}×${rec.height}`],
      rec.seed != null ? ['Seed', String(rec.seed)] : null,
      rec.steps ? ['步数', String(rec.steps)] : null,
      rec.scale != null ? ['CFG', String(rec.scale)] : null,
      rec.sampler ? ['采样器', rec.sampler] : null,
      ['时间', timeText(rec.createdAt)],
      ['来源', { generate: '本机生成', import: '导入' }[rec.source] || rec.source],
      ['存储', isCompressed(rec) ? `已压缩 ${fmtSize(rec.size)}（原 ${fmtSize(rec.originalSize)}）` : `原图 ${fmtSize(rec.size)}`],
    ].filter(Boolean);
    body.replaceChildren(
      h(
        'header.detail-top',
        {},
        iconBtn('ri-arrow-left-line', close, { title: '返回' }),
        h('div.detail-title', {}, rec.name || (idx >= 0 ? `${idx + 1} / ${order.length}` : '')),
        iconBtn(rec.favorite ? 'ri-heart-3-fill' : 'ri-heart-3-line', () => store.updateImages([rec.id], { favorite: !rec.favorite }), { title: '收藏', cls: rec.favorite ? 'fav' : '' }),
        iconBtn('ri-more-2-fill', () => moreMenu(), { title: '更多' }),
      ),
      h(
        'div.scroll',
        {},
        h('div.detail-nav', {},
          idx > 0 ? h('button.nav-arrow.left', { type: 'button', onclick: () => go(-1) }, icon('ri-arrow-left-s-line')) : null,
          imgWrap,
          idx >= 0 && idx < order.length - 1 ? h('button.nav-arrow.right', { type: 'button', onclick: () => go(1) }, icon('ri-arrow-right-s-line')) : null,
        ),
        h(
          'div.detail-actions',
          {},
          action('ri-edit-box-line', '送回工作台', toWorkbench),
          action('ri-download-2-line', '存到相册', save),
          action('ri-share-forward-line', '分享', doShare),
          action('ri-file-copy-line', '复制提示词', copyPrompt),
          action('ri-magic-line', '修图', operations),
        ),
        rec.trashed
          ? h('div.card.note', {}, icon('ri-delete-bin-line'), '这张图在回收站里。', btn('恢复', () => store.updateImages([rec.id], { trashed: false }), { cls: 'ghost small' }))
          : null,
        h(
          'section.card',
          {},
          h('div.card-title', {}, '提示词'),
          rec.prompt ? h('div.prompt-text', {}, rec.prompt) : h('div.help', {}, rec.hasMeta ? '（空）' : '这张图没有 NovelAI 生成信息'),
          state.settings.showTranslation ? translateLine(rec.prompt) : null,
        ),
        ...(rec.characters || []).map((c, i) =>
          h('section.card', {}, h('div.card-title', {}, `角色 ${i + 1}`), h('div.prompt-text', {}, c), state.settings.showTranslation ? translateLine(c) : null),
        ),
        rec.negative ? h('section.card', {}, h('div.card-title', {}, '负面提示词'), h('div.prompt-text.muted', {}, rec.negative)) : null,
        rec.picks?.length
          ? h('section.card', {}, h('div.card-title', {}, '随机块抽到'), rec.picks.map((p) => h('div.pick', {}, h('span.mono', {}, p.source), ' → ', p.text)))
          : null,
        h('section.card', {}, h('div.card-title', {}, '参数'), h('div.kv', {}, params.map(([k, v]) => [h('div.k', {}, k), h('div.v', {}, v)]))),
        h('div.bottom-space'),
      ),
    );
  }

  function action(ic, label, fn) {
    return h('button.action', { type: 'button', onclick: fn }, icon(ic), h('span', {}, label));
  }

  async function toWorkbench() {
    const d = await store.imageToDraft(rec);
    if (!d) return toast('这张图没有生成信息');
    if (!rec.draft && !d.vibes?.length) d.vibes = await imageVibeRefs(rec, d.model).catch(() => []);
    store.replaceDraft({ ...d, seed: rec.seed ?? d.seed, seedLocked: false });
    store.setStage(rec.id);
    close();
    emit('navigate', 'workbench');
    toast('已载入工作台（Seed 未固定，需要时在参数里固定）');
  }
  async function save() {
    const r = await saveImage(fileName(rec), await store.pngBytes(rec.id));
    toast(r === 'ok' ? '已保存到相册（Pictures/NAI Studio）' : r === 'permission' ? '请允许存储权限后再点一次' : r, r === 'ok' ? '' : 'error');
  }
  async function doShare() {
    const r = await share(fileName(rec), await store.pngBytes(rec.id));
    if (r !== 'ok') toast(r, 'error');
  }
  async function copyPrompt() {
    const v = await choose('复制', [
      { value: 'prompt', label: '正面提示词' },
      { value: 'all', label: '正面 + 角色 + 负面' },
      { value: 'negative', label: '负面提示词', disabled: !rec.negative },
    ]);
    if (!v) return;
    const text =
      v === 'prompt'
        ? rec.prompt
        : v === 'negative'
          ? rec.negative
          : [rec.prompt, ...(rec.characters || []).map((c, i) => `角色${i + 1}: ${c}`), rec.negative ? `负面: ${rec.negative}` : ''].filter(Boolean).join('\n\n');
    await copyText(text || '');
    toast('已复制');
  }

  async function operations() {
    const caps = MODELS[state.draft.model];
    const v = await choose('修图与参考', [
      { value: 'inpaint', label: '局部重绘', icon: 'ri-brush-line', hint: '涂出要重画的地方，其余保持不变' },
      { value: 'outpaint', label: '扩图', icon: 'ri-expand-diagonal-line', hint: '把画布往外拉，新区域由 AI 画出来' },
      { value: 'enhance', label: '增强', icon: 'ri-sparkling-line', hint: '用这张图的提示词再细化一遍，可同时放大' },
      { value: 'base', label: '用作底图（图生图）', icon: 'ri-image-2-line', disabled: !caps.img2img, hint: caps.img2img ? '' : '当前模型不支持' },
      { value: 'vibe', label: '用作 Vibe 参考', icon: 'ri-contrast-drop-2-line', disabled: !caps.vibe, hint: caps.vibe ? '' : '只在 V4.5 上可用' },
      { value: 'precise', label: '用作精确参考', icon: 'ri-user-star-line', disabled: !caps.precise, hint: caps.precise ? '' : '只在 V4.5 和 V5 上可用' },
      { value: 'upscale', label: '放大', icon: 'ri-zoom-in-line', hint: '用 NovelAI 放大，结果另存一张' },
      ...DIRECTOR_TOOLS.map((t) => ({ value: 'dir:' + t.id, label: t.name, icon: t.icon, hint: t.expensive ? '导演工具 · 较贵' : '导演工具' })),
    ]);
    if (!v) return;
    if (v === 'inpaint' || v === 'outpaint' || v === 'enhance') {
      const open = { inpaint: openInpaint, outpaint: openOutpaint, enhance: openEnhance }[v];
      open(rec, (last) => {
        rec = last;
        render();
      });
      return;
    }
    const blob = (await store.blobs(rec.id)).png;
    if (['base', 'vibe', 'precise'].includes(v)) {
      emit('use-reference', { kind: v, blob });
      close();
      emit('navigate', 'workbench');
      return;
    }
    if (state.settings.connection === 'relay' && v !== 'upscale') return toast('中转站不支持导演工具', 'error');
    if (v === 'upscale') {
      if (!(await confirmDialog('用 NovelAI 放大这张图？费用以 NovelAI 实际扣除为准（Opus 小图通常免费）。', { ok: '放大' }))) return;
      runOp('放大', async () => [await nai.upscale(state.settings, await asPngBlob(blob))]);
      return;
    }
    const tool = DIRECTOR_TOOLS.find((t) => 'dir:' + t.id === v);
    const est = nai.estimateDirector(tool.id, rec.width, rec.height, state.subscription);
    let opts = {};
    if (tool.prompt) {
      opts = await directorOptions(tool);
      if (!opts) return;
    }
    const ok = await confirmDialog(`${tool.name}：发送尺寸 ${est.size.width}×${est.size.height}，预计 ${est.anlas ? est.anlas + ' Anlas' : '免费'}${tool.id === 'bg-removal' ? '，会得到 3 张结果' : ''}。`, { ok: '开始' });
    if (!ok) return;
    runOp(tool.name, () => nai.director(state.settings, tool.id, blob, opts));
  }

  function runOp(label, fn) {
    toast(`正在${label}…`);
    store
      .runOperation(label, fn, rec)
      .then((last) => {
        toast(`${label}完成，已存进图库`);
        if (last) {
          rec = last;
          render();
        }
      })
      .catch((e) => toast(e.message, 'error'));
  }

  function directorOptions(tool) {
    return new Promise((resolve) => {
      let result = null;
      const prompt = h('input.input', { type: 'text', placeholder: tool.id === 'colorize' ? '颜色描述（英文，可留空）' : '补充描述（可留空）' });
      let emotion = 'happy';
      let defry = 0;
      const emo = h(
        'div.emotion-grid',
        {},
        EMOTIONS.map(([id, cn]) =>
          h('button' + (id === emotion ? '.active' : ''), {
            type: 'button',
            onclick: (e) => {
              emotion = id;
              emo.querySelectorAll('button').forEach((b) => b.classList.remove('active'));
              e.currentTarget.classList.add('active');
            },
          }, cn),
        ),
      );
      const defrySlider = slider({ label: '变化弱化 (defry)', min: 0, max: 5, step: 1, value: 0, format: (v) => (v === 0 ? '0（最强）' : String(v)), onChange: (v) => (defry = v) });
      sheet({
        title: tool.name,
        content: h(
          'div',
          {},
          tool.id === 'emotion' ? h('div.field', {}, h('label', {}, '表情'), emo) : null,
          h('div.field', {}, prompt),
          defrySlider,
        ),
        actions: [
          { label: '取消', cls: 'ghost' },
          { label: '下一步', cls: 'primary', onClick: () => (result = { prompt: prompt.value, emotion, defry }) },
        ],
        onClose: () => resolve(result),
      });
    });
  }

  async function moreMenu() {
    const v = await choose('这张图', [
      { value: 'rename', label: '改名', icon: 'ri-edit-line' },
      { value: 'collection', label: '加入收藏集', icon: 'ri-folder-add-line' },
      { value: 'seed', label: '用这张的 Seed', icon: 'ri-seedling-line', disabled: rec.seed == null },
      { value: 'pack', label: '把提示词存为组合', icon: 'ri-inbox-archive-line', disabled: !rec.hasMeta && !rec.draft },
      typeof rec.nsfw === 'boolean'
        ? { value: 'nsfw-auto', label: '恢复自动判断敏感', icon: 'ri-refresh-line', hint: rec.nsfw ? '现在：手动标为敏感' : '现在：手动标为不敏感' }
        : nsfwHit(rec)
          ? { value: 'nsfw-off', label: '标为不敏感', icon: 'ri-eye-line', hint: `因为有「${nsfwHit(rec)}」被当成敏感图` }
          : { value: 'nsfw-on', label: '标为敏感', icon: 'ri-eye-off-line', hint: '开了「模糊敏感图片」时会模糊显示' },
      rec.trashed
        ? { value: 'forever', label: '彻底删除', icon: 'ri-delete-bin-2-line' }
        : { value: 'trash', label: '移入回收站', icon: 'ri-delete-bin-line' },
    ]);
    if (v === 'rename') {
      const name = await promptDialog('名称', rec.name || '');
      if (name !== null) await store.updateImages([rec.id], { name: name.trim() });
    } else if (v === 'collection') addToCollection([rec.id]);
    else if (v === 'pack') {
      const d = await store.imageToDraft(rec);
      if (!d) return toast('这张图没有生成信息');
      savePackDialog(d, { title: '把这张图的提示词存为组合' });
    }
    else if (v === 'nsfw-on' || v === 'nsfw-off' || v === 'nsfw-auto') {
      await store.updateImages([rec.id], (img) => {
        if (v === 'nsfw-auto') {
          delete img.nsfw;
          return {};
        }
        return { nsfw: v === 'nsfw-on' };
      });
      toast(v === 'nsfw-on' ? '已标为敏感' : v === 'nsfw-off' ? '已标为不敏感' : '已恢复自动判断');
    } else if (v === 'seed') {
      store.setDraft({ seed: rec.seed, seedLocked: true });
      toast(`已固定 Seed ${rec.seed}`);
    } else if (v === 'trash') {
      await store.updateImages([rec.id], { trashed: true });
      toast('已移入回收站');
      close();
    } else if (v === 'forever') {
      if (await confirmDialog('彻底删除这张图？不能恢复。', { danger: true, ok: '删除' })) {
        await store.deleteForever([rec.id]);
        close();
      }
    }
  }

  render();
}

/** Full-screen image with pinch zoom and pan. */
export function openViewer(src) {
  const img = h('img', { src, alt: '', draggable: false });
  const layer = h('div.viewer', {}, img, h('button.viewer-close', { type: 'button', onclick: () => close() }, icon('ri-close-line')));
  document.body.append(layer);
  let scale = 1;
  let x = 0;
  let y = 0;
  const pts = new Map();
  let startDist = 0;
  let startScale = 1;
  let last = null;
  let lastTap = 0;
  const apply = () => (img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`);
  layer.addEventListener('pointerdown', (e) => {
    layer.setPointerCapture(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      startDist = Math.hypot(a.x - b.x, a.y - b.y);
      startScale = scale;
    }
    last = { x: e.clientX, y: e.clientY };
    const now = Date.now();
    if (pts.size === 1 && now - lastTap < 280) {
      scale = scale > 1 ? 1 : 2.5;
      if (scale === 1) x = y = 0;
      apply();
    }
    lastTap = now;
  });
  layer.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      scale = Math.min(8, Math.max(1, (startScale * Math.hypot(a.x - b.x, a.y - b.y)) / (startDist || 1)));
      apply();
    } else if (pts.size === 1 && scale > 1 && last) {
      x += e.clientX - last.x;
      y += e.clientY - last.y;
      last = { x: e.clientX, y: e.clientY };
      apply();
    }
  });
  const up = (e) => {
    pts.delete(e.pointerId);
    if (scale <= 1.01) {
      scale = 1;
      x = y = 0;
      apply();
    }
  };
  layer.addEventListener('pointerup', up);
  layer.addEventListener('pointercancel', up);
  const close = () => {
    release();
    img.removeAttribute('src');
    layer.remove();
  };
  const release = pushBack(close);
}

/** A sheet with the library grid to pick one image. */
export function pickFromLibrary(title = '从图库选') {
  return new Promise((resolve) => {
    let picked = null;
    const items = state.images.filter((i) => !i.trashed).sort((a, b) => b.createdAt - a.createdAt).slice(0, 300);
    const grid = h('div.grid.pick-grid');
    const wallPick = masonry(grid, { minColumn: 110 });
    const idByImg = new WeakMap();
    const pickIo = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const im = e.target;
        pickIo.unobserve(im);
        const id = idByImg.get(im);
        if (id) store.thumbUrl(id).then((u) => { if (u) im.src = u; });
      }
    }, { rootMargin: '300px' });
    const s = sheet({
      title,
      full: true,
      content: items.length ? grid : h('div.empty', {}, '图库是空的'),
      onClose: () => {
        pickIo.disconnect();
        wallPick.dispose?.();
        resolve(picked);
      },
    });
    for (const img of items) {
      const im = h('img', { alt: '', decoding: 'async' });
      idByImg.set(im, img.id);
      pickIo.observe(im);
      wallPick.add(
        h('button.tile' + (shouldBlur(img) ? '.blurred' : ''), {
          type: 'button',
          style: { aspectRatio: `${img.width} / ${img.height}` },
          onclick: () => {
            picked = img;
            s.close();
          },
        }, im),
        (img.height || 1) / (img.width || 1),
      );
    }
  });
}
