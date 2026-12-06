// 扩图 screen: drag the four edges (or pick a ratio) to grow the canvas; AI draws the new area.
import { h, icon, iconBtn, btn, sheet, toast, confirmDialog, pushBack, segmented, debounce } from './ui.js';
import { promptEditor } from './editor.js';
import * as store from './store.js';
import { state } from './store.js';
import * as nai from './nai.js';
import { MODELS, INPAINT_MODELS, fitSize } from './models.js';
import { EDGES, EMPTY, STEP, room, ratioEdges, recommendMode, outpaintCanvas, outpaintSteps, buildOutpaintStep, runOutpaint } from './outpaintcore.js';
import { MAX_SOURCE_AREA } from './inpaintcore.js';

const RATIOS = [
  ['16:9', 16 / 9],
  ['3:2', 3 / 2],
  ['1:1', 1],
  ['2:3', 2 / 3],
  ['9:16', 9 / 16],
];
const SIDE = { left: '左', right: '右', top: '上', bottom: '下' };
const OPPOSITE = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' };

async function estimateAll(draft, source, edges, mode) {
  const steps = outpaintSteps(source, edges, mode);
  let anlas = 0;
  let free = true;
  for (const step of steps) {
    const built = await buildOutpaintStep(draft, store.helpers, null, source, step, { dryRun: true });
    const e = nai.estimate(built.request, state.subscription, 1, 0);
    anlas += e.anlas;
    free &&= e.free;
  }
  return { steps, anlas, free };
}

/** Opens the outpaint screen for a library picture. onResult(record) gets the new picture. */
export async function openOutpaint(rec, onResult) {
  const blob = (await store.blobs(rec.id))?.png;
  if (!blob) return toast('找不到这张图', 'error');
  if (rec.width * rec.height > MAX_SOURCE_AREA / 4) return toast('这张图太大，手机上不能扩图', 'error');
  const source = await createImageBitmap(blob);
  const W = source.width;
  const H = source.height;
  const url = URL.createObjectURL(blob);
  const imageDraft = await store.imageToDraft(rec).catch(() => null);
  const priceDraft = () => imageDraft || state.draft;

  let edges = { ...EMPTY };
  let mode = null; // null: follow the recommendation
  const opus = () => state.subscription?.active && state.subscription.tier >= 3;
  const currentMode = () => mode || recommendMode(edges, opus());

  // ---------- layout ----------
  const img = h('img.op-img', { src: url, alt: '', draggable: false });
  const frame = h('div.op-frame');
  const handles = Object.fromEntries(EDGES.map((e) => [e, h('div.op-handle.' + e, { 'data-side': e }, h('i'))]));
  const stage = h('div.op-stage', {}, frame, img, ...Object.values(handles));
  const sizeLine = h('div.op-size');
  const costLine = h('div.ip-cost.op-cost');
  const ratioRow = h('div.op-ratios');
  const modeBox = h('div.op-mode');
  const nextBtn = btn('下一步', next, { cls: 'primary', iconName: 'ri-arrow-right-line' });
  const resetBtn = iconBtn('ri-arrow-go-back-line', () => {
    edges = { ...EMPTY };
    mode = null;
    fit();
  }, { title: '还原' });
  const bar = h('div.ip-bar.op-bar', {}, h('div.ip-hint', {}, '拖四条边往外拉，或点一个比例'), ratioRow, sizeLine, modeBox, h('div.ip-next', {}, costLine, nextBtn));
  const layer = h('div.inpaint-layer.outpaint-layer', {}, h('header.detail-top', {}, iconBtn('ri-arrow-left-line', () => tryClose(), { title: '返回' }), h('div.detail-title', {}, '扩图'), resetBtn), stage, bar);
  document.body.append(layer);
  requestAnimationFrame(() => layer.classList.add('open'));

  // screen position of the picture and the scale; the picture stays put while an edge is dragged
  let view = { s: 1, ix: 0, iy: 0 };
  function fit() {
    const r = stage.getBoundingClientRect();
    const cw = W + edges.left + edges.right;
    const ch = H + edges.top + edges.bottom;
    const pad = 0.28 * Math.max(W, H); // room to keep dragging
    const s = Math.min((r.width - 24) / (cw + 2 * pad), (r.height - 24) / (ch + 2 * pad));
    const ox = (r.width - cw * s) / 2;
    const oy = (r.height - ch * s) / 2;
    view = { s, ix: ox + edges.left * s, iy: oy + edges.top * s };
    draw();
    update();
  }
  function draw() {
    const { s, ix, iy } = view;
    const cw = (W + edges.left + edges.right) * s;
    const ch = (H + edges.top + edges.bottom) * s;
    const fx = ix - edges.left * s;
    const fy = iy - edges.top * s;
    Object.assign(frame.style, { left: `${fx}px`, top: `${fy}px`, width: `${cw}px`, height: `${ch}px` });
    Object.assign(img.style, { left: `${ix}px`, top: `${iy}px`, width: `${W * s}px`, height: `${H * s}px` });
    const place = (el, x, y) => (el.style.transform = `translate(${x}px, ${y}px)`);
    place(handles.left, fx, fy + ch / 2);
    place(handles.right, fx + cw, fy + ch / 2);
    place(handles.top, fx + cw / 2, fy);
    place(handles.bottom, fx + cw / 2, fy + ch);
    frame.classList.toggle('grown', EDGES.some((e) => edges[e] > 0));
  }

  const refreshCost = debounce(async () => {
    if (!EDGES.some((e) => edges[e] > 0)) {
      costLine.textContent = '';
      nextBtn.disabled = true;
      return;
    }
    try {
      if (!INPAINT_MODELS[priceDraft().model]) throw new nai.ApiError('这个模型不能扩图');
      const e = await estimateAll(priceDraft(), { width: W, height: H }, edges, currentMode());
      nextBtn.disabled = false;
      costLine.textContent =
        state.settings.connection === 'relay'
          ? `${e.steps.length} 次请求，按中转站计费`
          : `${e.steps.length > 1 ? `分 ${e.steps.length} 块 · ` : ''}${e.free ? '预计免费（Opus 免费范围内）' : `预计 ${e.anlas} Anlas${state.subscription ? '' : '（连接后才知道是否免费）'}`}`;
    } catch (err) {
      nextBtn.disabled = true;
      costLine.textContent = err.message;
    }
  }, 200);

  function update() {
    const grown = EDGES.filter((e) => edges[e] > 0);
    const cw = W + edges.left + edges.right;
    const ch = H + edges.top + edges.bottom;
    sizeLine.textContent = grown.length ? `${W}×${H} → ${cw}×${ch} · ${grown.map((e) => `${SIDE[e]} ${edges[e]}`).join(' · ')}` : `原图 ${W}×${H}`;
    ratioRow.replaceChildren(
      ...RATIOS.map(([name, r]) => {
        const to = ratioEdges(W, H, r);
        const on = grown.length && Math.abs(cw / ch - r) < 0.01;
        return h('button.mini' + (on ? '.on' : ''), { type: 'button', disabled: !to, onclick: () => {
          edges = { ...to };
          mode = null;
          fit();
        } }, name);
      }),
    );
    const m = currentMode();
    modeBox.replaceChildren(
      grown.length
        ? h(
            'div.field-row',
            {},
            h('label', {}, '画法'),
            segmented([['whole', '一次画完'], ['edges', '按边分块']], m, (v) => {
              mode = v;
              update();
            }, { small: true }),
          )
        : '',
      grown.length ? h('div.help', {}, m === 'edges' ? '一条边一块，每块都在免费尺寸内，细节更好，按顺序一块块画。' : '整张缩到 100 万像素画一次，快，但大图的新区域会糊一些。') : '',
    );
    refreshCost();
  }

  // ---------- dragging the edges ----------
  for (const side of EDGES) {
    const el = handles[side];
    let start = null;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture?.(e.pointerId);
      start = { x: e.clientX, y: e.clientY, value: edges[side], id: e.pointerId };
      el.classList.add('active');
    });
    el.addEventListener('pointermove', (e) => {
      if (!start || e.pointerId !== start.id) return;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      const delta = (side === 'left' ? -dx : side === 'right' ? dx : side === 'top' ? -dy : dy) / view.s;
      const max = room(side === 'left' || side === 'right' ? W : H) - edges[OPPOSITE[side]];
      const v = Math.max(0, Math.min(Math.floor(max / STEP) * STEP, Math.round((start.value + delta) / STEP) * STEP));
      if (v === edges[side]) return;
      edges = { ...edges, [side]: v };
      if (mode && EDGES.filter((x) => edges[x] > 0).length < 2) mode = null;
      draw();
      update();
    });
    const end = (e) => {
      if (!start || e.pointerId !== start.id) return;
      start = null;
      el.classList.remove('active');
      stage.classList.add('settle');
      fit();
      setTimeout(() => stage.classList.remove('settle'), 260);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }
  const onResize = () => fit();
  window.addEventListener('resize', onResize);

  // ---------- closing ----------
  let closed = false;
  let started = false;
  let release = pushBack(tryClose);
  function close() {
    if (closed) return;
    closed = true;
    URL.revokeObjectURL(url);
    if (!started) source.close?.();
    release();
    window.removeEventListener('resize', onResize);
    layer.classList.remove('open');
    setTimeout(() => {
      layer.remove();
    }, 220);
  }
  async function tryClose() {
    release();
    if (EDGES.some((e) => edges[e] > 0) && !(await confirmDialog('放弃已经拉好的范围？', { ok: '放弃', cancel: '继续' }))) {
      release = pushBack(tryClose);
      return;
    }
    close();
  }

  // ---------- prompt and send ----------
  function next() {
    try {
      outpaintCanvas({ width: W, height: H }, edges);
    } catch (e) {
      return toast(e.message, 'error');
    }
    const options = [];
    if (imageDraft) options.push(['image', '这张图的']);
    options.push(['workbench', '工作台的']);
    let from = options[0][0];
    let d;
    const editors = [];
    const promptBox = h('div.ip-prompts');
    const cost = h('div.ip-cost');
    const modelLine = h('div.help');
    let ok = false;
    const refresh = debounce(async () => {
      try {
        if (!INPAINT_MODELS[d.model]) throw new nai.ApiError('这个模型不能扩图');
        const e = await estimateAll(d, { width: W, height: H }, edges, currentMode());
        ok = true;
        cost.textContent = state.settings.connection === 'relay' ? '按中转站计费' : e.free ? '预计免费（Opus 免费范围内）' : `预计 ${e.anlas} Anlas`;
      } catch (err) {
        ok = false;
        cost.textContent = err.message;
      }
    }, 200);
    function load() {
      editors.splice(0).forEach((e) => e.dispose?.());
      d = structuredClone(from === 'image' ? imageDraft : state.draft);
      const caps = MODELS[d.model];
      modelLine.textContent = `用 ${caps.name} 的重绘模型画新区域；负面提示词和参数沿用${from === 'image' ? '这张图' : '工作台'}的，参考图不参与扩图。`;
      const main = promptEditor({ title: '提示词', model: () => d.model, controls: true, get: () => d.prompt, set: (v) => {
        d.prompt = v;
        refresh();
      }, allowRandom: true, placeholder: '新区域里要有什么' });
      editors.push(main);
      const chars = d.characters.map((c, i) => {
        const ed = promptEditor({ title: c.name || `角色 ${i + 1}`, model: () => d.model, get: () => d.characters[i].prompt, set: (v) => (d.characters[i].prompt = v), allowRandom: true });
        editors.push(ed);
        return h('div.char-card' + (c.enabled === false ? '.disabled' : ''), {}, ed);
      });
      promptBox.replaceChildren(main, ...chars);
      refresh();
    }
    sheet({
      title: '新区域画什么',
      full: true,
      content: h(
        'div',
        {},
        options.length > 1
          ? h('div.field', {}, h('div.field-row', {}, h('label', {}, '提示词用'), segmented(options, from, (v) => {
              from = v;
              load();
            }, { small: true })))
          : h('div.help', {}, '这张图没有生成信息，用工作台当前的提示词和参数。'),
        h('div.help.op-tip', {}, icon('ri-lightbulb-line'), ' 写新区域里要有什么（背景、地面、天空…）。照搬原图的提示词，容易在新区域里再画出一个人。'),
        h('div.card.ip-card', {}, promptBox),
        modelLine,
        cost,
      ),
      actions: [
        { label: '返回调整', cls: 'ghost' },
        {
          label: '开始扩图',
          cls: 'primary',
          icon: 'ri-expand-diagonal-line',
          onClick: () => {
            const st = state.settings;
            if (st.connection === 'official' && !st.token) return toast('先在「设置」里填写 NovelAI 持久令牌', 'error'), false;
            if (st.connection === 'relay' && (!st.relayUrl || !st.relayKey)) return toast('先在「设置」里填写中转站地址和 Key', 'error'), false;
            if (!ok) return toast(cost.textContent || '还不能开始', 'error'), false;
            start(d);
          },
        },
      ],
      onClose: () => editors.forEach((e) => e.dispose?.()),
    });
    load();
  }

  function start(d) {
    if (closed) return;
    const e = { ...edges };
    const m = currentMode();
    const grown = { width: W + e.left + e.right, height: H + e.top + e.bottom };
    const extra = { draft: { ...structuredClone(d), base: null, vibes: [], precise: [], ...fitSize(grown.width, grown.height), seedLocked: false }, picks: [] };
    started = true;
    close();
    toast('开始扩图…');
    store
      .runOperation(
        '扩图',
        async () => {
          const r = await runOutpaint(d, store.helpers, source, e, m, (req) => nai.generate(state.settings, req), (i, n) => n > 1 && i > 0 && toast(`扩图：第 ${i + 1}/${n} 块`));
          extra.picks = r.picks;
          return [r.png];
        },
        rec,
        extra,
      )
      .finally(() => source.close?.())
      .then((last) => {
        toast('扩图完成，已存进图库');
        if (last) onResult?.(last);
      })
      .catch((err) => toast(err.message, 'error'));
  }

  requestAnimationFrame(() => fit());
}
