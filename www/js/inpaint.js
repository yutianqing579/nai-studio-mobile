// Inpainting screen: paint a mask with a finger, adjust the prompt, repaint that part.
import { h, icon, iconBtn, btn, sheet, toast, confirmDialog, pushBack, segmented, slider, debounce } from './ui.js';
import { promptEditor } from './editor.js';
import * as store from './store.js';
import { state } from './store.js';
import * as nai from './nai.js';
import { MODELS, INPAINT_MODELS, fitSize } from './models.js';
import { buildInpaint, compositeInpaint, estimateInpaint, planInpaint, MAX_SOURCE_AREA } from './inpaintcore.js';

const MASK_EDGE = 1536;
const MASK_COLOR = '#ff2e7e';

/** Opens the painter for a library image. onResult(record) is called when the repaint is stored. */
export async function openInpaint(rec, onResult) {
  if (rec.width * rec.height > MAX_SOURCE_AREA) return toast('这张图太大，手机上不能局部重绘', 'error');
  const blob = (await store.blobs(rec.id))?.png;
  if (!blob) return toast('找不到这张图', 'error');
  const source = await createImageBitmap(blob);
  const url = URL.createObjectURL(blob);
  const imageDraft = await store.imageToDraft(rec).catch(() => null);

  const k = Math.min(1, MASK_EDGE / Math.max(source.width, source.height));
  const mask = h('canvas.ip-mask', { width: Math.max(1, Math.round(source.width * k)), height: Math.max(1, Math.round(source.height * k)) });
  const ctx = mask.getContext('2d', { willReadFrequently: true });
  const strokes = [];
  let erase = false;
  let brush = 6; // percent of the longer edge

  // ---------- drawing ----------
  const lineWidth = (pct) => (pct / 100) * Math.max(mask.width, mask.height);
  function paint(stroke, from = 0) {
    ctx.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over';
    ctx.strokeStyle = ctx.fillStyle = MASK_COLOR;
    ctx.lineWidth = stroke.width;
    ctx.lineCap = ctx.lineJoin = 'round';
    const pts = stroke.pts;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0], pts[0][1], stroke.width / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    ctx.beginPath();
    const start = Math.max(0, from - 1);
    ctx.moveTo(pts[start][0], pts[start][1]);
    for (let i = start + 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
  }
  function redraw() {
    ctx.globalCompositeOperation = 'source-over';
    ctx.clearRect(0, 0, mask.width, mask.height);
    for (const s of strokes) paint(s);
    updateBar();
  }

  // ---------- layout ----------
  const img = h('img', { src: url, alt: '', draggable: false });
  const wrap = h('div.ip-wrap', {}, img, mask);
  const stage = h('div.ip-stage', {}, wrap);
  const undoBtn = iconBtn('ri-arrow-go-back-line', () => {
    strokes.pop();
    redraw();
  }, { title: '撤销' });
  const clearBtn = iconBtn('ri-delete-bin-line', () => {
    strokes.length = 0;
    redraw();
  }, { title: '清空' });
  const nextBtn = btn('下一步', next, { cls: 'primary', iconName: 'ri-arrow-right-line' });
  const hint = h('div.ip-hint', {}, '单指涂抹要重画的地方，双指缩放和移动');
  const sizeOut = h('span.slider-value', {}, `${brush}%`);
  const sizeInput = h('input.range', { type: 'range', min: 1, max: 25, step: 1, value: brush });
  sizeInput.addEventListener('input', () => {
    brush = Number(sizeInput.value);
    sizeOut.textContent = `${brush}%`;
    showCursor();
  });
  const cursor = h('div.ip-cursor');
  stage.append(cursor);
  let cursorTimer;
  function showCursor() {
    const size = (lineWidth(brush) / mask.width) * wrap.getBoundingClientRect().width;
    cursor.style.width = cursor.style.height = `${size}px`;
    cursor.classList.add('show');
    clearTimeout(cursorTimer);
    cursorTimer = setTimeout(() => cursor.classList.remove('show'), 700);
  }
  const bar = h(
    'div.ip-bar',
    {},
    hint,
    h(
      'div.ip-tools',
      {},
      segmented([[false, '画笔'], [true, '橡皮']], erase, (v) => (erase = v), { small: true }),
      h('div.ip-size', {}, h('span.muted', {}, '粗细'), sizeInput, sizeOut),
    ),
    h('div.ip-next', {}, h('div.ip-plan.muted'), nextBtn),
  );
  const layer = h(
    'div.inpaint-layer',
    {},
    h('header.detail-top', {}, iconBtn('ri-arrow-left-line', () => tryClose(), { title: '返回' }), h('div.detail-title', {}, '局部重绘'), undoBtn, clearBtn),
    stage,
    bar,
  );
  document.body.append(layer);
  requestAnimationFrame(() => layer.classList.add('open'));

  function updateBar() {
    undoBtn.disabled = clearBtn.disabled = !strokes.length;
    const plan = bar.querySelector('.ip-plan');
    try {
      const { rect, size } = planInpaint(source, mask);
      const whole = rect.width === source.width && rect.height === source.height;
      plan.textContent = whole ? `整张送去重画 · ${size.width}×${size.height}` : `只重画涂抹附近 ${rect.width}×${rect.height}`;
      nextBtn.disabled = false;
    } catch (e) {
      plan.textContent = strokes.length ? e.message : '';
      nextBtn.disabled = true;
    }
  }

  // ---------- fit, zoom and pan ----------
  let base = { left: 0, top: 0, width: 0, height: 0 };
  const view = { s: 1, x: 0, y: 0 };
  function fit() {
    if (closed) return;
    const r = stage.getBoundingClientRect();
    const scale = Math.min((r.width - 16) / source.width, (r.height - 16) / source.height);
    base = { width: source.width * scale, height: source.height * scale };
    base.left = (r.width - base.width) / 2;
    base.top = (r.height - base.height) / 2;
    Object.assign(wrap.style, { left: `${base.left}px`, top: `${base.top}px`, width: `${base.width}px`, height: `${base.height}px` });
    apply();
  }
  function apply() {
    if (view.s <= 1.001) Object.assign(view, { s: 1, x: 0, y: 0 });
    else {
      // keep the picture from being dragged entirely off the stage
      const maxX = base.width * 0.5;
      const maxY = base.height * 0.5;
      view.x = Math.max(-base.width * view.s + base.width - maxX, Math.min(maxX, view.x));
      view.y = Math.max(-base.height * view.s + base.height - maxY, Math.min(maxY, view.y));
    }
    wrap.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.s})`;
  }
  const onResize = () => fit();
  window.addEventListener('resize', onResize);

  const pts = new Map();
  let current = null;
  let pinch = null;
  let blocked = false; // after a two-finger gesture, wait until all fingers lift
  const toMask = (e) => {
    const r = mask.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * mask.width, ((e.clientY - r.top) / r.height) * mask.height];
  };
  stage.addEventListener('pointerdown', (e) => {
    stage.setPointerCapture?.(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1 && !blocked) {
      current = { erase, width: lineWidth(brush), pts: [toMask(e)] };
      strokes.push(current);
      paint(current);
    } else if (pts.size === 2) {
      if (current) {
        // the first finger was the start of a pinch, not a stroke
        strokes.pop();
        current = null;
        redraw();
      }
      blocked = true;
      const [a, b] = [...pts.values()];
      const r = stage.getBoundingClientRect();
      pinch = {
        dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        s: view.s,
        // the picture point under the midpoint, in unscaled wrap pixels
        px: ((a.x + b.x) / 2 - r.left - base.left - view.x) / view.s,
        py: ((a.y + b.y) / 2 - r.top - base.top - view.y) / view.s,
      };
    }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pts.size >= 2) {
      const [a, b] = [...pts.values()];
      const r = stage.getBoundingClientRect();
      view.s = Math.min(8, Math.max(1, (pinch.s * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.dist));
      view.x = (a.x + b.x) / 2 - r.left - base.left - pinch.px * view.s;
      view.y = (a.y + b.y) / 2 - r.top - base.top - pinch.py * view.s;
      apply();
    } else if (current) {
      const events = e.getCoalescedEvents?.() || [e];
      const from = current.pts.length;
      for (const ev of events.length ? events : [e]) current.pts.push(toMask(ev));
      paint(current, from);
    }
  });
  const lift = (e) => {
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch = null;
    if (pts.size === 0) {
      blocked = false;
      if (current) {
        current = null;
        updateBar();
      }
    }
  };
  stage.addEventListener('pointerup', lift);
  stage.addEventListener('pointercancel', lift);
  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = stage.getBoundingClientRect();
    const px = (e.clientX - r.left - base.left - view.x) / view.s;
    const py = (e.clientY - r.top - base.top - view.y) / view.s;
    view.s = Math.min(8, Math.max(1, view.s * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
    view.x = e.clientX - r.left - base.left - px * view.s;
    view.y = e.clientY - r.top - base.top - py * view.s;
    apply();
  }, { passive: false });

  // ---------- closing ----------
  let closed = false;
  let started = false;
  let release = pushBack(tryClose);
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(cursorTimer);
    mask.width = mask.height = 0;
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
    if (strokes.length && !(await confirmDialog('放弃已经涂好的范围？', { ok: '放弃', cancel: '继续涂' }))) {
      release = pushBack(tryClose);
      return;
    }
    close();
  }

  // ---------- prompt and send ----------
  function next() {
    const options = [];
    if (imageDraft) options.push(['image', '这张图的']);
    options.push(['workbench', '工作台的']);
    let from = options[0][0];
    let strength = 1;
    let d;
    const editors = [];
    const promptBox = h('div.ip-prompts');
    const cost = h('div.ip-cost');
    const modelLine = h('div.help');
    const startBtnState = { ok: false };

    const refreshCost = debounce(async () => {
      try {
        const built = await buildInpaint(d, store.helpers, { source, mask, strength, dryRun: true });
        startBtnState.ok = true;
        if (state.settings.connection === 'relay') cost.textContent = '按中转站计费';
        else {
          const e = estimateInpaint(built, state.subscription);
          cost.textContent = e.free ? '预计免费（Opus 免费范围内）' : `预计 ${e.anlas} Anlas${state.subscription ? '' : '（连接后才知道是否免费）'}`;
        }
      } catch (e) {
        startBtnState.ok = false;
        cost.textContent = e.message;
      }
    }, 200);

    function load() {
      editors.splice(0).forEach((e) => e.dispose?.());
      d = structuredClone(from === 'image' ? imageDraft : state.draft);
      const caps = MODELS[d.model];
      const medium = caps.effort && d.effort === 'Medium';
      modelLine.textContent = `用 ${caps.name}${medium ? ' · Medium' : ''} 的重绘模型；负面提示词和参数沿用${from === 'image' ? '这张图' : '工作台'}的，参考图不参与重绘。`;
      const main = promptEditor({
        title: '提示词',
        model: () => d.model,
        controls: true,
        get: () => d.prompt,
        set: (v) => {
          d.prompt = v;
          refreshCost();
        },
        allowRandom: true,
        placeholder: '重画的部分想要什么样',
      });
      editors.push(main);
      const chars = d.characters.map((c, i) => {
        const ed = promptEditor({
          title: c.name || `角色 ${i + 1}`,
          model: () => d.model,
          get: () => d.characters[i].prompt,
          set: (v) => (d.characters[i].prompt = v),
          allowRandom: true,
        });
        editors.push(ed);
        return h('div.char-card' + (c.enabled === false ? '.disabled' : ''), {}, ed);
      });
      promptBox.replaceChildren(main, ...chars);
      refreshCost();
    }

    const s = sheet({
      title: '重画成什么样',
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
        h('div.card.ip-card', {}, promptBox),
        slider({
          label: '重绘强度',
          min: 0.05,
          max: 1,
          step: 0.05,
          value: strength,
          format: (v) => (v >= 1 ? '1（完全重画）' : v.toFixed(2)),
          onChange: (v) => {
            strength = Math.round(v * 100) / 100;
            refreshCost();
          },
          help: '调低会保留原来的大致样子，只做小改动。',
        }),
        modelLine,
        cost,
      ),
      actions: [
        { label: '返回继续涂', cls: 'ghost' },
        {
          label: '开始重绘',
          cls: 'primary',
          icon: 'ri-brush-line',
          onClick: () => {
            const st = state.settings;
            if (st.connection === 'official' && !st.token) {
              toast('先在「设置」里填写 NovelAI 持久令牌', 'error');
              return false;
            }
            if (st.connection === 'relay' && (!st.relayUrl || !st.relayKey)) {
              toast('先在「设置」里填写中转站地址和 Key', 'error');
              return false;
            }
            if (!INPAINT_MODELS[d.model]) {
              toast('这个模型不能局部重绘', 'error');
              return false;
            }
            if (!startBtnState.ok) {
              toast(cost.textContent || '还不能开始', 'error');
              return false;
            }
            start(d, strength);
          },
        },
      ],
      onClose: () => editors.forEach((e) => e.dispose?.()),
    });
    load();
    return s;
  }

  function start(d, strength) {
    if (closed) return;
    // keep a private copy of the mask: the painter closes right away
    const frozen = document.createElement('canvas');
    frozen.width = mask.width;
    frozen.height = mask.height;
    frozen.getContext('2d').drawImage(mask, 0, 0);
    const stored = { ...structuredClone(d), base: null, vibes: [], precise: [], ...fitSize(source.width, source.height), seedLocked: false };
    const extra = { draft: stored, picks: [] };
    started = true;
    close();
    toast('开始局部重绘…');
    store
      .runOperation(
        '局部重绘',
        async () => {
          const built = await buildInpaint(d, store.helpers, { source, mask: frozen, strength });
          extra.picks = built.picks;
          extra.seed = built.seed;
          const png = await nai.generate(state.settings, built.request);
          return [await compositeInpaint(source, png, built, frozen)];
        },
        rec,
        extra,
      )
      .finally(() => {
        source.close?.();
        frozen.width = frozen.height = 0;
      })
      .then((last) => {
        toast('局部重绘完成，已存进图库');
        if (last) onResult?.(last);
      })
      .catch((e) => toast(e.message, 'error'));
  }

  // wait for layout before fitting
  requestAnimationFrame(() => {
    fit();
    updateBar();
  });
}
