// Workbench: the draft, references, parameters and generating.
import { h, icon, iconBtn, btn, sheet, toast, choose, confirmDialog, promptDialog, segmented, toggle, slider, field, debounce, longPress, fill } from './ui.js';
import { promptEditor } from './editor.js';
import * as store from './store.js';
import { state, setDraft, replaceDraft, on, emit } from './store.js';
import {
  MODELS, MODEL_ORDER, SAMPLERS, NOISE_SCHEDULES, QUALITY_LABEL, UC_LABEL, SIZE_PRESETS, GRID_COLS, normalizeDraft, fitSize,
  PRECISE_KINDS, keepsOutfit,
} from './models.js';
import { pickFiles } from './native.js';
import { readPngDeep, metaToDraft, toPngBytes, isPngBytes } from './png.js';
import { TIER_NAMES } from './nai.js';
import { openDetail, pickFromLibrary } from './library.js';
import { openInpaint } from './inpaint.js';
import { openOutpaint } from './outpaint.js';
import { openEnhance } from './enhance.js';
import { shouldBlur, revealOne } from './nsfw.js';
import { vibeEntries, vibeEntry, pickVibe, refFor, saveRefToLibrary, embeddedVibeRefs, imageVibeRefs } from './vibes.js';
import { fixedInfo } from './vibefile.js';
import { openAssistant } from './assist.js';
import { savePackDialog } from './packs.js';

let editors = [];

export function workbenchView({ goto }) {
  const el = h('div.view.workbench');
  const header = h('header.topbar');
  const stage = h('section.stage-card');
  const queueBar = h('div.queue-bar');
  const strip = h('div.recent-strip');
  const sections = h('div.wb-sections');
  const genBar = h('div.gen-bar');
  el.append(header, h('div.scroll', {}, stage, queueBar, strip, sections, h('div.bottom-space')), genBar);

  // ---------- header ----------
  function renderHeader() {
    const d = state.draft;
    const caps = MODELS[d.model];
    const sub = state.subscription;
    const relay = state.settings.connection === 'relay';
    header.replaceChildren(
      h(
        'button.model-pill',
        { type: 'button', onclick: chooseModel },
        h('span.model-name', {}, caps.name),
        caps.effort ? h('span.model-effort', {}, d.effort === 'Medium' ? 'Medium' : 'High') : null,
        icon('ri-arrow-down-s-line'),
      ),
      h('div.spacer'),
      iconBtn('ri-inbox-archive-line', () => savePackDialog(state.draft), { title: '打包存为组合' }),
      iconBtn('ri-image-add-line', readImage, { title: '读图' }),
      h(
        'button.anlas-pill',
        { type: 'button', onclick: refreshAnlas },
        icon('ri-copper-coin-line'),
        relay ? '中转站' : sub ? String(sub.anlas) : '—',
        sub && !relay ? h('span.tier', {}, TIER_NAMES[sub.tier] || '') : null,
      ),
    );
  }

  async function refreshAnlas() {
    if (state.settings.connection === 'relay') return toast('中转站的额度请到中转站网站查看');
    if (!state.settings.token) {
      toast('先在设置里填写持久令牌');
      return goto('settings');
    }
    try {
      toast('正在查询…');
      const s = await store.refreshSubscription();
      toast(`Anlas：${s.anlas}（${TIER_NAMES[s.tier] || '未知'}${s.active ? '' : '，订阅未生效'}）`);
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  async function chooseModel() {
    const d = state.draft;
    const options = [];
    for (const id of MODEL_ORDER) {
      const caps = MODELS[id];
      const can = caps.vibe ? '支持底图、Vibe、精确参考' : caps.precise ? '支持底图、精确参考' : '不支持参考图';
      if (caps.effort) {
        options.push({ value: id + '|High', label: caps.name, hint: `Effort High · ${can}` });
        options.push({
          value: id + '|Medium',
          label: caps.name + ' · Medium',
          hint: d.precise.length ? '有精确参考时不能用 Medium' : '固定 14 步，更省 Anlas，只用负面预设，不能用精确参考',
          disabled: d.precise.length > 0,
        });
      } else options.push({ value: id + '|', label: caps.name, hint: can });
    }
    const cur = d.model + '|' + (MODELS[d.model].effort ? d.effort || 'High' : '');
    const v = await choose('选择模型', options, cur);
    if (!v || v === cur) return;
    const [model, effort] = v.split('|');
    const caps = MODELS[model];
    const lost = [];
    if (!caps.vibe && d.vibes.length) lost.push('Vibe');
    if (!caps.precise && d.precise.length) lost.push('精确参考');
    if (caps.precise && !caps.precise.outfit && d.precise.some((r) => r.type === 'costume')) lost.push('服装参考');
    if (caps.precise && d.precise.some((r) => (r.strength ?? 1) > caps.precise.strengthMax))
      toast(`${caps.name} 的精确参考强度最高 ${caps.precise.strengthMax}，超过的会调低`);
    if (!caps.img2img && d.base) lost.push('底图');
    if (d.characters.length > caps.maxCharacters) lost.push(`超出 ${caps.maxCharacters} 个的角色`);
    if (lost.length && !(await confirmDialog(`${caps.name} 不支持${lost.join('、')}，切换后会移除它们。`, { ok: '切换' }))) return;
    const next = { ...d, model, effort: effort || null };
    if (d.characters.length > caps.maxCharacters) next.characters = d.characters.slice(0, caps.maxCharacters);
    const oldCaps = MODELS[d.model];
    if (d.steps === oldCaps.defaults.steps && d.scale === oldCaps.defaults.scale) {
      next.steps = caps.defaults.steps;
      next.scale = caps.defaults.scale;
    }
    replaceDraft(normalizeDraft(next));
  }

  async function readImage() {
    const [file] = await pickFiles({ accept: 'image/png,image/webp,image/*' });
    if (!file) return;
    await loadImageFile(file);
  }

  // ---------- stage ----------
  let stageUrl = '';
  let stageSeq = 0;
  function revokeStageUrl() {
    if (stageUrl) {
      URL.revokeObjectURL(stageUrl);
      stageUrl = '';
    }
  }
  async function renderStage() {
    const ticket = ++stageSeq;
    const id = state.stageId;
    const rec = id && store.imageById(id);
    if (!rec || rec.trashed) {
      revokeStageUrl();
      stage.replaceChildren(
        h('div.stage-empty', {}, icon('ri-quill-pen-line'), h('div', {}, '写好提示词，点下面的「生成」'), h('div.help', {}, '生成的图会自动存进图库')),
      );
      return;
    }
    const url = await store.fullUrl(id);
    if (ticket !== stageSeq) {
      if (url) URL.revokeObjectURL(url);
      return;
    }
    revokeStageUrl();
    stageUrl = url;
    stage.replaceChildren(
      h(
        'button.stage-img' + (shouldBlur(rec) ? '.blurred' : ''),
        { type: 'button', onclick: () => (shouldBlur(rec) ? revealOne(rec.id) : openDetail(id)), style: { aspectRatio: `${rec.width} / ${rec.height}` } },
        h('img', { src: url, alt: '', decoding: 'async' }),
        shouldBlur(rec) ? h('div.blur-cover', {}, icon('ri-eye-off-line'), h('span', {}, '点一下显示')) : null,
      ),
      h(
        'div.stage-meta',
        {},
        h('span', {}, `${rec.width}×${rec.height}`),
        rec.seed != null ? h('span.stage-seed', {}, `Seed ${rec.seed}`) : null,
        h(
          'div.stage-actions',
          {},
          iconBtn('ri-arrow-go-back-line', () => useImageDraft(rec), { title: '回到这张的提示词' }),
          rec.seed != null
            ? iconBtn('ri-seedling-line', () => {
                setDraft({ seed: rec.seed, seedLocked: true });
                toast(`已固定 Seed ${rec.seed}`);
              }, { title: '用这张的 Seed' })
            : null,
          iconBtn('ri-brush-line', () => openInpaint(rec), { title: '局部重绘' }),
          iconBtn('ri-magic-line', async () => {
            const v = await choose('修图', [
              { value: 'enhance', label: '增强', icon: 'ri-sparkling-line', hint: '用这张图的提示词再细化一遍，可同时放大' },
              { value: 'outpaint', label: '扩图', icon: 'ri-expand-diagonal-line', hint: '把画布往外拉，新区域由 AI 画出来' },
              { value: 'more', label: '放大、导演工具…', icon: 'ri-more-line', hint: '在大图里打开全部操作' },
            ]);
            if (v === 'enhance') openEnhance(rec);
            else if (v === 'outpaint') openOutpaint(rec);
            else if (v === 'more') openDetail(id);
          }, { title: '增强与扩图' }),
          iconBtn('ri-fullscreen-line', () => openDetail(id), { title: '查看' }),
        ),
      ),
    );
  }

  async function useImageDraft(rec) {
    const d = await store.imageToDraft(rec);
    if (!d) return toast('这张图没有生成信息');
    if (!(await confirmDialog('用这张图的提示词和参数替换当前草稿？', { ok: '替换' }))) return;
    if (!rec.draft && !d.vibes?.length) d.vibes = await imageVibeRefs(rec, d.model);
    replaceDraft({ ...d, seed: rec.seed ?? d.seed, seedLocked: false });
    toast(d.vibes?.length && !rec.draft ? `已载入，也带上了图里的 ${d.vibes.length} 个 Vibe` : '已载入');
  }

  // ---------- queue ----------
  let tick;
  function renderQueue() {
    const q = store.queueSummary();
    const lastFail = [...state.queue].reverse().find((j) => j.status === 'failed' && !j.dismissed);
    clearInterval(tick);
    genBtn.querySelector('span').textContent = q.paused ? '加入队列' : '生成';
    genBtn.classList.toggle('paused', q.paused);
    const open = () => openQueue();
    const text = (...kids) => h('button.queue-text', { type: 'button', onclick: open }, ...kids);
    if (q.active || q.held) {
      const run = state.queue.find((j) => j.status === 'running');
      const label = run?.op ? `正在${run.label}` : run ? (q.paused ? '生成完这张就暂停' : '正在生成') : q.paused ? '队列已暂停' : '暂缓中';
      const left = q.waiting + (run && !run.op ? 1 : 0);
      // only the seconds change every tick; the buttons stay put so a tap never lands on a replaced one
      const secs = h('span.muted');
      const drawSecs = () => (secs.textContent = run ? ` · ${Math.round((Date.now() - run.startedAt) / 1000)}s` : '');
      fill(
        queueBar,
        run ? h('div.spinner') : icon(q.paused ? 'ri-pause-circle-line' : 'ri-time-line'),
        text(label, left ? ` · 还剩 ${left} 张` : '', q.held ? h('span.muted', {}, ` · 暂缓 ${q.held}`) : null, secs),
        q.paused
          ? btn('继续', () => store.resumeQueue(), { cls: 'primary small' })
          : q.waiting
            ? btn('暂停', () => store.pauseQueue(), { cls: 'ghost small' })
            : null,
        run || q.waiting ? btn('停止', stopAll, { cls: 'ghost small' }) : null,
      );
      queueBar.className = 'queue-bar active' + (q.paused ? ' paused' : '');
      drawSecs();
      if (run) tick = setInterval(drawSecs, 1000);
    } else if (lastFail) {
      queueBar.className = 'queue-bar error';
      fill(
        queueBar,
        icon('ri-error-warning-line'),
        text(lastFail.error || '生成失败'),
        lastFail.draft ? btn('重试', () => store.retryJob(lastFail), { cls: 'ghost small' }) : null,
        iconBtn('ri-close-line', () => {
          lastFail.dismissed = true;
          renderQueue();
        }),
      );
    } else {
      queueBar.replaceChildren();
      queueBar.className = 'queue-bar';
    }
  }

  function stopAll() {
    const undo = store.cancelQueued();
    toast('已停止，排着的都取消了', '', { action: '撤销', onAction: undo });
  }

  /** The queue, batch by batch: reorder, recount, hold, remove. */
  function openQueue() {
    const head = h('div.queue-head');
    const list = h('div.queue-list');
    const draw = () => {
      const q = store.queueSummary();
      const batches = store.queueBatches();
      fill(
        head,
        h('div.queue-status', {}, q.paused ? '已暂停' : q.running ? '生成中' : batches.length ? '排队中' : '队列是空的', q.waiting || q.held ? h('span.muted', {}, ` · 待生成 ${q.waiting} 张${q.held ? `，暂缓 ${q.held} 张` : ''}`) : null),
        h('div.spacer'),
        q.paused ? btn('继续', () => store.resumeQueue(), { cls: 'primary small', iconName: 'ri-play-fill' }) : q.waiting ? btn('暂停', () => store.pauseQueue(), { cls: 'ghost small', iconName: 'ri-pause-fill' }) : null,
      );
      const waitingIds = batches.filter((b) => b.queued || b.held).map((b) => b.id);
      const rows = batches.map((b) => {
        const caps = MODELS[b.draft.model];
        const left = b.queued + b.held;
        const pos = waitingIds.indexOf(b.id);
        const state_ = b.running ? '生成中' : b.held && !b.queued ? '暂缓' : `第 ${pos + 1} 份`;
        const preview = (b.draft.prompt || b.draft.characters?.map((c) => c.prompt).join(' | ') || '（没有提示词）').slice(0, 90);
        return h(
          'div.queue-item' + (b.running ? '.running' : '') + (b.held && !b.queued ? '.held' : ''),
          { 'data-batch': b.id },
          h('div.queue-item-top', {}, h('span.queue-badge', {}, state_), h('span.queue-meta', {}, `${caps?.name || b.draft.model} · ${b.draft.width}×${b.draft.height}${b.done ? ` · 已出 ${b.done} 张` : ''}`)),
          h('div.queue-prompt', {}, preview),
          h(
            'div.queue-controls',
            {},
            h('div.counter.small', {},
              iconBtn('ri-subtract-line', () => store.setBatchCount(b.id, left - 1), { title: '少一张' }),
              h('span.count-value', {}, String(left)),
              iconBtn('ri-add-line', () => store.setBatchCount(b.id, left + 1), { title: '多一张' }),
            ),
            h('span.muted.queue-unit', {}, b.running ? '张排着' : '张'),
            h('div.spacer'),
            b.running ? btn('跳过这张', () => store.skipCurrent(), { cls: 'ghost small' }) : null,
            !b.running ? iconBtn('ri-arrow-up-line', () => store.moveBatch(b.id, -1), { title: '往前' }) : null,
            !b.running ? iconBtn('ri-arrow-down-line', () => store.moveBatch(b.id, 1), { title: '往后' }) : null,
            left ? iconBtn(b.held && !b.queued ? 'ri-play-line' : 'ri-pause-line', () => store.holdBatch(b.id, !(b.held && !b.queued)), { title: b.held && !b.queued ? '恢复' : '暂缓' }) : null,
            left
              ? iconBtn('ri-delete-bin-line', () => {
                  const undo = store.removeBatch(b.id);
                  toast(`已移除 ${left} 张`, '', { action: '撤销', onAction: undo });
                }, { title: '移除' })
              : null,
          ),
        );
      });
      const fails = state.queue.filter((j) => j.status === 'failed' && !j.dismissed && j.draft).slice(-3);
      list.replaceChildren(
        ...(rows.length ? rows : [h('div.help', {}, '没有排着的图。长按「生成」可以选「加入队列，先不开始」，先排好几份再一起生成。')]),
        ...(fails.length
          ? [
              h('div.queue-fails-title', {}, '最近失败'),
              ...fails.map((j) =>
                h('div.queue-fail', {}, icon('ri-error-warning-line'), h('span', {}, j.error || '生成失败'), btn('重试', () => store.retryJob(j), { cls: 'ghost small' })),
              ),
            ]
          : []),
      );
    };
    const off = on('queue', draw);
    draw();
    sheet({
      title: '生成队列',
      content: h('div.queue-sheet', {}, head, list),
      onClose: () => off(),
      actions: [
        { label: '全部停止', cls: 'danger ghost', onClick: () => stopAll() },
        { label: '好', cls: 'primary' },
      ],
    });
  }

  // ---------- recent strip ----------
  const stripNodes = new Map();
  let stripFrame = 0;
  function renderStripNow() {
    stripFrame = 0;
    const recent = state.images.filter((i) => !i.trashed && i.source !== 'import').slice(0, 24);
    if (!recent.length) {
      stripNodes.clear();
      strip.replaceChildren();
      return;
    }
    const keep = new Set(recent.map((r) => r.id));
    for (const [id, node] of stripNodes) {
      if (!keep.has(id)) {
        node.querySelector('img')?.removeAttribute('src');
        stripNodes.delete(id);
      }
    }
    const items = recent.map((r) => {
      let item = stripNodes.get(r.id);
      if (!item) {
        const im = h('img', { alt: '', loading: 'lazy', decoding: 'async' });
        item = h('button.strip-item', { type: 'button', 'data-id': r.id, onclick: () => store.setStage(r.id) }, im);
        stripNodes.set(r.id, item);
      }
      const im = item.querySelector('img');
      store.thumbUrl(r.id).then((u) => {
        if (u && stripNodes.get(r.id) === item && im.src !== u) im.src = u;
      });
      item.className = 'strip-item' + (r.id === state.stageId ? ' active' : '') + (shouldBlur(r) ? ' blurred' : '');
      return item;
    });
    strip.replaceChildren(...items);
  }
  function renderStrip() {
    if (stripFrame) return;
    stripFrame = requestAnimationFrame(renderStripNow);
  }

  // ---------- sections ----------
  function renderSections() {
    editors.forEach((e) => e.dispose?.());
    editors = [];
    const d = state.draft;
    const caps = MODELS[d.model];
    const medium = caps.effort && d.effort === 'Medium';

    const base = promptEditor({
      title: '提示词',
      modeKey: 'base',
      model: () => state.draft.model,
      controls: 'button',
      get: () => state.draft.prompt,
      set: (v) => setDraft({ prompt: v }, { silent: true }),
      allowRandom: true,
      placeholder: '输入英文 Tag，或用中文搜索',
      extraTools: () => h('button.pos-btn.assist-btn', { type: 'button', onclick: () => openAssistant() }, icon('ri-translate'), '中文写'),
    });
    const neg = promptEditor({
      title: '负面提示词',
      modeKey: 'negative',
      model: () => state.draft.model,
      badge: d.uc !== 'None' || medium ? `+ ${UC_LABEL[medium ? 'Heavy' : d.uc]}预设` : null,
      get: () => state.draft.negative,
      set: (v) => setDraft({ negative: v }, { silent: true }),
      placeholder: '不想出现的内容',
    });
    editors.push(base, neg);

    sections.replaceChildren(
      h('section.card', {}, base, qualityLine()),
      charactersCard(),
      medium
        ? h('section.card.note', {}, icon('ri-information-line'), 'Medium 不使用自定义负面提示词，固定用「重度」负面预设。')
        : h('section.card', {}, neg),
      referencesCard(),
      paramsCard(),
    );
  }

  function qualityLine() {
    const d = state.draft;
    if (d.quality === 'None') return null;
    return h('div.auto-note', {}, icon('ri-magic-line'), `生成时自动追加${QUALITY_LABEL[d.quality]}质量词`);
  }

  function charactersCard() {
    const d = state.draft;
    const caps = MODELS[d.model];
    const card = h('section.card');
    const list = h('div.char-list');
    d.characters.forEach((c, i) => {
      const ed = promptEditor({
        title: c.name || `角色 ${i + 1}`,
        modeKey: `char:${c.id || i}`,
        model: () => state.draft.model,
        controls: true,
        get: () => state.draft.characters[i]?.prompt || '',
        set: (v) => {
          state.draft.characters[i].prompt = v;
          setDraft({}, { silent: true });
        },
        allowRandom: true,
        placeholder: '这个角色的外貌、动作',
        extraTools: () => [
          !d.aiPositions
            ? h('button.pos-btn', { type: 'button', onclick: () => pickPosition(i) }, icon('ri-crosshair-2-line'), c.pos || 'C3')
            : null,
          iconBtn('ri-settings-4-line', () => characterMenu(i), { title: '角色操作' }),
        ],
      });
      const negEd = promptEditor({
        title: '负面',
        modeKey: `charneg:${c.id || i}`,
        model: () => state.draft.model,
        get: () => state.draft.characters[i]?.negative || '',
        set: (v) => {
          state.draft.characters[i].negative = v;
          setDraft({}, { silent: true });
        },
        placeholder: '这个角色不要的内容',
      });
      editors.push(ed, negEd);
      const negWrap = h('div.char-neg' + (c.negative ? '.open' : ''), {}, negEd);
      list.append(
        h(
          'div.char-card' + (c.enabled === false ? '.disabled' : ''),
          {},
          ed,
          h('button.link-btn', { type: 'button', onclick: () => negWrap.classList.toggle('open') }, icon('ri-forbid-line'), c.negative ? '角色负面' : '加角色负面'),
          negWrap,
        ),
      );
    });
    card.append(
      h(
        'div.card-head',
        {},
        h('div.card-title', {}, '角色', h('span.count', {}, `${d.characters.length}/${caps.maxCharacters}`)),
        d.characters.length
          ? h('label.inline-toggle', {}, h('span', {}, 'AI 定位'), toggle(d.aiPositions, (v) => {
              setDraft({ aiPositions: v });
            }))
          : null,
        btn('添加', addCharacter, { iconName: 'ri-user-add-line', cls: 'ghost small', disabled: d.characters.length >= caps.maxCharacters }),
      ),
      d.characters.length ? list : h('div.help', {}, '多人画面时给每个角色单独写提示词，互不串色。'),
    );
    return card;
  }

  async function addCharacter() {
    const d = state.draft;
    const n = d.characters.length + 1;
    const choice = state.materials.filter((m) => m.kind === 'character');
    let prompt = '';
    let negative = '';
    let name = `角色 ${n}`;
    if (choice.length) {
      const v = await choose('添加角色', [{ value: '__new', label: '空白角色', icon: 'ri-user-add-line' }, ...choice.map((m) => ({ value: m.id, label: m.name, hint: m.text.slice(0, 60), icon: 'ri-user-star-line' }))]);
      if (!v) return;
      const m = choice.find((x) => x.id === v);
      if (m) {
        prompt = m.text;
        negative = m.negative || '';
        name = m.name;
      }
    }
    const cells = ['B3', 'D3', 'C3', 'A3', 'E3', 'C2'];
    d.characters.push({ id: 'c' + Date.now().toString(36), name, prompt, negative, pos: cells[(n - 1) % cells.length], enabled: true });
    setDraft({});
  }

  async function characterMenu(i) {
    const d = state.draft;
    const c = d.characters[i];
    const v = await choose(c.name || `角色 ${i + 1}`, [
      { value: 'rename', label: '改名', icon: 'ri-edit-line' },
      { value: 'up', label: '上移', icon: 'ri-arrow-up-line', disabled: i === 0 },
      { value: 'down', label: '下移', icon: 'ri-arrow-down-line', disabled: i === d.characters.length - 1 },
      { value: 'toggle', label: c.enabled === false ? '启用' : '暂时停用', icon: 'ri-eye-off-line' },
      { value: 'save', label: '存为角色素材', icon: 'ri-bookmark-line' },
      { value: 'delete', label: '删除角色', icon: 'ri-delete-bin-line' },
    ]);
    if (v === 'rename') {
      const name = await promptDialog('角色名', c.name);
      if (name) c.name = name;
    } else if (v === 'up' || v === 'down') {
      const j = v === 'up' ? i - 1 : i + 1;
      [d.characters[i], d.characters[j]] = [d.characters[j], d.characters[i]];
    } else if (v === 'toggle') c.enabled = c.enabled === false;
    else if (v === 'save') {
      await store.saveMaterial({ kind: 'character', name: c.name || `角色 ${i + 1}`, text: c.prompt, negative: c.negative });
      toast('已存为角色素材');
      return;
    } else if (v === 'delete') {
      if (!(await confirmDialog(`删除「${c.name}」？`, { danger: true, ok: '删除' }))) return;
      d.characters.splice(i, 1);
    } else return;
    setDraft({});
  }

  function pickPosition(i) {
    const c = state.draft.characters[i];
    const grid = h('div.pos-grid');
    for (let r = 1; r <= 5; r++)
      for (const col of GRID_COLS) {
        const cell = col + r;
        const taken = state.draft.characters.filter((x, j) => j !== i && x.pos === cell).map((x) => x.name?.slice(0, 2));
        grid.append(
          h(
            'button' + (c.pos === cell ? '.active' : ''),
            {
              type: 'button',
              onclick: () => {
                c.pos = cell;
                setDraft({});
                s.close();
              },
            },
            cell,
            taken.length ? h('small', {}, taken.join('')) : null,
          ),
        );
      }
    const s = sheet({ title: `${c.name} 的位置`, content: h('div', {}, h('p.help', {}, '画面分成 5×5 格，A–E 从左到右，1–5 从上到下。'), grid) });
  }

  // ---------- references ----------
  function referencesCard() {
    const d = state.draft;
    const caps = MODELS[d.model];
    const card = h('section.card');
    const rows = h('div.ref-rows');
    if (d.base) rows.append(refRow('底图', d.base, () => editBase(), () => setDraft({ base: null })));
    d.vibes.forEach((v, i) =>
      rows.append(refRow('Vibe', v, () => editVibe(i), () => {
        d.vibes.splice(i, 1);
        setDraft({});
      })),
    );
    d.precise.forEach((p, i) =>
      rows.append(refRow('精确参考', p, () => editPrecise(i), () => {
        d.precise.splice(i, 1);
        setDraft({});
      })),
    );
    const adders = h(
      'div.ref-adders',
      {},
      btn('底图', () => addReference('base'), { iconName: 'ri-image-2-line', cls: 'ghost small', disabled: !caps.img2img }),
      btn('Vibe', () => addReference('vibe'), { iconName: 'ri-contrast-drop-2-line', cls: 'ghost small', disabled: !caps.vibe || d.precise.length > 0 || d.vibes.length >= 16 }),
      btn('精确参考', () => addReference('precise'), { iconName: 'ri-user-star-line', cls: 'ghost small', disabled: !caps.precise || d.vibes.length > 0 || d.precise.length >= 16 }),
    );
    card.append(
      h('div.card-head', {}, h('div.card-title', {}, '参考图'), h('div.spacer')),
      rows,
      adders,
      !caps.precise && !caps.img2img
        ? h('div.help', {}, `${caps.name} 不支持参考图。`)
        : !caps.vibe
          ? h('div.help', {}, 'Vibe 目前只在 V4.5 上可用。精确参考每个每张图 5 Anlas（Opus 也收），有精确参考时只能用 High。')
          : h('div.help', {}, 'Vibe 和精确参考不能同时用。新的 Vibe 首次生成前要编码，每张图每个设置 2 Anlas；精确参考每个每张图 5 Anlas。'),
    );
    return card;
  }

  function preciseDesc(ref) {
    const pc = MODELS[state.draft.model].precise;
    const kind = Object.fromEntries(PRECISE_KINDS)[ref.type] || '角色和画风';
    const outfit = pc?.outfit && (ref.type === 'character' || ref.type === 'character&style') ? (keepsOutfit(ref) ? ' · 保持原服装' : ' · 不限服装') : '';
    return `${kind}${outfit} · 强度 ${ref.strength ?? 1}${pc?.fidelity ? ` · 保真 ${ref.fidelity ?? 1}` : ''}`;
  }

  function refRow(kind, ref, onEdit, onRemove) {
    const img = h('img', { alt: '', decoding: 'async' });
    const entry = ref.vibe ? vibeEntry(ref.vibe) : null;
    if (ref.key) store.thumbUrl(ref.key).then((u) => (img.src = u));
    else if (entry?.thumb) img.src = entry.thumb;
    const desc =
      kind === '底图'
        ? `强度 ${ref.strength} · 噪声 ${ref.noise}`
        : kind === 'Vibe'
          ? `${entry ? `${entry.name} · ` : ref.vibe ? '（已从 Vibe 库删除）· ' : ''}强度 ${ref.strength} · 信息提取 ${ref.info}`
          : preciseDesc(ref);
    return h(
      'div.ref-row',
      {},
      h('button.ref-thumb', { type: 'button', onclick: onEdit }, img),
      h('button.ref-text', { type: 'button', onclick: onEdit }, h('div.ref-kind', {}, kind), h('div.ref-desc', {}, desc)),
      iconBtn('ri-close-line', onRemove, { title: '移除' }),
    );
  }

  async function sourceBlob(title) {
    const v = await choose(title, [
      { value: 'library', label: '从图库选', icon: 'ri-gallery-line' },
      { value: 'file', label: '从手机选图', icon: 'ri-folder-image-line' },
    ]);
    if (v === 'library') {
      const rec = await pickFromLibrary(title);
      if (!rec) return null;
      return (await store.blobs(rec.id))?.png || null;
    }
    if (v === 'file') {
      const [f] = await pickFiles({ accept: 'image/*' });
      return f || null;
    }
    return null;
  }

  async function addReference(kind, presetBlob) {
    if (kind === 'vibe' && !presetBlob && vibeEntries().length) {
      const v = await choose('添加 Vibe', [
        { value: 'lib', label: '从 Vibe 库选', icon: 'ri-contrast-drop-2-line', hint: '已经编码过的不再扣编码费' },
        { value: 'image', label: '用一张图', icon: 'ri-image-line', hint: '第一次生成前要编码（2 Anlas）' },
      ]);
      if (!v) return;
      if (v === 'lib') {
        const entry = await pickVibe();
        if (!entry) return;
        const d = state.draft;
        if (d.vibes.some((r) => r.vibe === entry.id)) return toast('已经加过这个 Vibe 了');
        d.vibes.push(refFor(entry, d.model));
        store.saveMaterial({ ...entry, uses: (entry.uses || 0) + 1 });
        setDraft({});
        return;
      }
    }
    const blob = presetBlob || (await sourceBlob({ base: '选择底图', vibe: '选择 Vibe 参考图', precise: '选择精确参考图' }[kind]));
    if (!blob) return;
    const ref = await store.storeReference(blob);
    const d = state.draft;
    if (kind === 'base') {
      setDraft({ base: { key: ref.key, strength: 0.7, noise: 0, width: ref.width, height: ref.height } });
      const fit = fitSize(ref.width, ref.height);
      if (fit.width !== d.width || fit.height !== d.height) {
        if (await confirmDialog(`把生成尺寸改成底图比例 ${fit.width}×${fit.height}？`, { ok: '改', cancel: '不改' })) setDraft(fit);
      }
    } else if (kind === 'vibe') {
      d.vibes.push({ key: ref.key, strength: 0.6, info: 1 });
      setDraft({});
    } else {
      d.precise.push({ key: ref.key, type: 'character&style', strength: 1, fidelity: 1 });
      if (MODELS[d.model].effort && d.effort === 'Medium') {
        d.effort = 'High';
        toast('精确参考需要 High，已从 Medium 切到 High');
      }
      setDraft({});
    }
  }

  function editBase() {
    const b = { ...state.draft.base };
    sheet({
      title: '底图设置',
      content: h(
        'div',
        {},
        slider({ label: '强度', min: 0.01, max: 0.99, step: 0.01, value: b.strength, onChange: (v) => (b.strength = v), help: '越高越偏离底图' }),
        slider({ label: '噪声', min: 0, max: 0.99, step: 0.01, value: b.noise, onChange: (v) => (b.noise = v), help: '加噪声能增加细节变化' }),
      ),
      actions: [{ label: '完成', cls: 'primary', onClick: () => setDraft({ base: b }) }],
    });
  }
  function editVibe(i) {
    const v = { ...state.draft.vibes[i] };
    const entry = v.vibe ? vibeEntry(v.vibe) : null;
    const fixed = entry ? fixedInfo(entry, state.draft.model) : null;
    sheet({
      title: entry ? `Vibe · ${entry.name}` : 'Vibe 设置',
      content: h(
        'div',
        {},
        slider({ label: '参考强度', min: 0, max: 1, step: 0.01, value: v.strength, onChange: (x) => (v.strength = x) }),
        fixed != null
          ? h('div.field', {}, h('div.field-row', {}, h('label', {}, '信息提取'), h('span', {}, String(fixed))), h('div.help', {}, '这个 Vibe 只带编码、没有原图，信息提取固定为编码时的值。'))
          : slider({ label: '信息提取', min: 0.01, max: 1, step: 0.01, value: v.info, onChange: (x) => (v.info = x), help: entry ? 'Vibe 库里没有这个值的编码时会重新编码一次（2 Anlas），之后存进库里' : '改了信息提取需要重新编码（2 Anlas）' }),
        !v.vibe && v.key
          ? btn('存进 Vibe 库', async () => {
              const added = await saveRefToLibrary(v);
              if (added) {
                state.draft.vibes[i] = { ...state.draft.vibes[i], vibe: added.id };
                setDraft({});
              }
            }, { iconName: 'ri-inbox-archive-line', cls: 'ghost small' })
          : null,
      ),
      actions: [{ label: '完成', cls: 'primary', onClick: () => {
        state.draft.vibes[i] = v;
        setDraft({});
      } }],
    });
  }
  function editPrecise(i) {
    const p = { ...state.draft.precise[i] };
    const pc = MODELS[state.draft.model].precise;
    const kinds = PRECISE_KINDS.filter(([k]) => pc.outfit || k !== 'costume');
    const outfitBox = h('div');
    const renderOutfit = () => {
      const show = pc.outfit && (p.type === 'character' || p.type === 'character&style');
      outfitBox.replaceChildren(
        ...(show
          ? [field('保持原服装', toggle(keepsOutfit(p), (v) => (p.keepOutfit = v)), '开：沿用参考图里的服装；关：只参考人物，服装按提示词。')]
          : []),
      );
    };
    renderOutfit();
    sheet({
      title: '精确参考设置',
      content: h(
        'div',
        {},
        h('div.field', {}, h('label', {}, '参考内容'), segmented(kinds, p.type, (v) => {
          p.type = v;
          p.keepOutfit = undefined;
          renderOutfit();
        }, { small: true })),
        outfitBox,
        slider({
          label: '强度',
          min: 0,
          max: pc.strengthMax,
          step: pc.strengthMax > 1 ? 0.05 : 0.01,
          value: Math.min(pc.strengthMax, p.strength ?? 1),
          onChange: (x) => (p.strength = x),
          help: pc.strengthMax > 1 ? 'V5 的范围是 0–5，1 在中间；官方说强度调得较高时效果通常更好。' : null,
        }),
        pc.fidelity ? slider({ label: '保真', min: 0, max: 1, step: 0.01, value: p.fidelity ?? 1, onChange: (x) => (p.fidelity = x), help: '越高越贴近参考图，越难用提示词改动' }) : null,
        h('div.help', {}, `每个精确参考每张图额外 5 Anlas。${pc.outfit ? '「服装」只参考衣服；多个角色参考会混成一个角色。' : ''}`),
      ),
      actions: [{ label: '完成', cls: 'primary', onClick: () => {
        state.draft.precise[i] = p;
        setDraft({});
      } }],
    });
  }

  // ---------- params ----------
  function paramsCard() {
    const d = state.draft;
    const caps = MODELS[d.model];
    const medium = caps.effort && d.effort === 'Medium';
    const preset = SIZE_PRESETS.find((p) => p.width === d.width && p.height === d.height);
    const sizeChips = h(
      'div.size-chips',
      {},
      SIZE_PRESETS.map((p) =>
        h('button.size-chip' + (preset?.id === p.id ? '.active' : ''), { type: 'button', onclick: () => setDraft({ width: p.width, height: p.height }) },
          h('span.ratio', { style: { aspectRatio: `${p.width}/${p.height}` } }),
          h('span', {}, p.name),
          h('small', {}, `${p.width}×${p.height}`),
        ),
      ),
      h('button.size-chip' + (!preset ? '.active' : ''), { type: 'button', onclick: customSize }, icon('ri-ruler-line'), h('span', {}, '自定义'), h('small', {}, !preset ? `${d.width}×${d.height}` : '')),
    );
    const big = d.width * d.height > 1048576;
    const seedInput = h('input.input.seed-input', {
      type: 'number',
      inputmode: 'numeric',
      placeholder: '随机',
      value: d.seedLocked && Number.isFinite(d.seed) ? d.seed : '',
    });
    seedInput.addEventListener('change', () => {
      const n = Number(seedInput.value);
      if (seedInput.value === '' || !Number.isFinite(n)) setDraft({ seedLocked: false });
      else setDraft({ seed: Math.min(4294967295, Math.max(0, Math.floor(n))), seedLocked: true });
    });
    return h(
      'section.card.params',
      {},
      h('div.card-head', {}, h('div.card-title', {}, '参数')),
      h('div.field', {}, h('div.field-row', {}, h('label', {}, '尺寸'), big ? h('span.warn-text', {}, '超过 1MP，Opus 也收费') : null), sizeChips),
      field('质量词', segmented(caps.qualities.map((q) => [q, QUALITY_LABEL[q]]), d.quality, (v) => setDraft({ quality: v }), { small: true })),
      medium ? null : field('负面预设', segmented(caps.ucPresets.map((q) => [q, UC_LABEL[q]]), d.uc, (v) => setDraft({ uc: v }), { small: true })),
      medium
        ? h('div.help', {}, 'Medium：14 步 · Euler Ancestral · 无 Rescale')
        : slider({ label: '步数', min: 1, max: 50, step: 1, value: d.steps, onChange: (v, end) => setDraft({ steps: v }, { silent: !end }), help: d.steps > 28 ? '超过 28 步 Opus 也收费' : null }),
      slider({ label: '提示词引导 (CFG)', min: 0, max: 10, step: 0.1, value: d.scale, onChange: (v, end) => setDraft({ scale: v }, { silent: !end }) }),
      medium ? null : slider({ label: 'Rescale', min: 0, max: 1, step: 0.02, value: d.rescale, onChange: (v, end) => setDraft({ rescale: v }, { silent: !end }) }),
      medium
        ? null
        : field('采样器', h('button.select-btn', { type: 'button', onclick: async () => {
            const v = await choose('采样器', SAMPLERS.map(([id, name]) => ({ value: id, label: name })), d.sampler);
            if (v) setDraft({ sampler: v });
          } }, SAMPLERS.find(([id]) => id === d.sampler)?.[1] || d.sampler, icon('ri-arrow-down-s-line'))),
      caps.noise && !medium
        ? field('噪声计划', h('button.select-btn', { type: 'button', onclick: async () => {
            const v = await choose('噪声计划', NOISE_SCHEDULES.map((n) => ({ value: n, label: n })), d.noise);
            if (v) setDraft({ noise: v });
          } }, d.noise, icon('ri-arrow-down-s-line')))
        : null,
      h(
        'div.field',
        {},
        h('div.field-row', {}, h('label', {}, 'Seed'), h('span.muted', {}, d.seedLocked ? '已固定' : '每张随机')),
        h(
          'div.seed-row',
          {},
          seedInput,
          iconBtn('ri-dice-5-line', () => setDraft({ seed: crypto.getRandomValues(new Uint32Array(1))[0], seedLocked: true }), { title: '随机一个并固定' }),
          iconBtn(d.seedLocked ? 'ri-lock-line' : 'ri-lock-unlock-line', () => setDraft({ seedLocked: !d.seedLocked }), { title: '固定 / 取消固定' }),
        ),
      ),
    );
  }

  async function customSize() {
    const d = state.draft;
    const w = h('input.input', { type: 'number', value: d.width, inputmode: 'numeric' });
    const hh = h('input.input', { type: 'number', value: d.height, inputmode: 'numeric' });
    sheet({
      title: '自定义尺寸',
      content: h('div', {}, h('div.two-col', {}, field('宽', w), field('高', hh)), h('p.help', {}, '会自动取 64 的倍数，单边最多 2048，面积最多 1536×2048。')),
      actions: [{ label: '确定', cls: 'primary', onClick: () => setDraft(fitSize(Number(w.value), Number(hh.value))) }],
    });
  }

  // ---------- generate bar ----------
  let count = 1;
  const estimateEl = h('div.estimate');
  const countEl = h('span.count-value', {}, '1');
  const genBtn = h('button.btn.primary.gen-btn', { type: 'button', onclick: () => generate() }, icon('ri-sparkling-2-fill'), h('span', {}, '生成'));
  // long press: queue without starting, to line up several batches first
  longPress(genBtn, {
    onLong: async () => {
      const paused = state.queuePaused;
      const v = await choose('生成', [
        { value: 'now', label: paused ? '加入队列并继续生成' : '立即生成', icon: 'ri-sparkling-2-fill' },
        { value: 'later', label: '加入队列，先不开始', hint: '先排好几份，再在队列里点「继续」', icon: 'ri-time-line' },
        { value: 'queue', label: '查看队列', icon: 'ri-list-check-2' },
      ]);
      if (v === 'queue') openQueue();
      else if (v) generate({ start: v === 'now' });
    },
  });
  genBar.append(
    h('div.counter', {},
      iconBtn('ri-subtract-line', () => setCount(count - 1)),
      countEl,
      iconBtn('ri-add-line', () => setCount(count + 1)),
    ),
    estimateEl,
    genBtn,
  );
  function setCount(n) {
    count = Math.max(1, Math.min(100, n));
    countEl.textContent = String(count);
    updateEstimate();
  }
  const updateEstimate = debounce(async () => {
    try {
      if (state.settings.connection === 'relay') {
        estimateEl.replaceChildren(h('span', {}, `${count} 张`), h('small', {}, '按中转站计费'));
        return;
      }
      const e = await store.estimateDraft(state.draft, count);
      estimateEl.replaceChildren(
        h('span', {}, e.free ? '免费' : `${e.anlas} Anlas`),
        h('small', {}, !state.subscription ? '连接后显示是否免费' : e.free ? 'Opus 免费范围内' : e.baseFree && e.precise ? `Opus 免基础价，精确参考每张 ${e.precise}` : `每张 ${e.perImage}`),
      );
    } catch (err) {
      estimateEl.replaceChildren(h('span.warn-text', {}, '无法估价'), h('small', {}, err.message.slice(0, 30)));
    }
  }, 250);

  async function generate({ start } = {}) {
    const s = state.settings;
    if (s.connection === 'official' && !s.token) {
      toast('先在「设置」里填写 NovelAI 持久令牌', 'error');
      return goto('settings');
    }
    if (s.connection === 'relay' && (!s.relayUrl || !s.relayKey)) {
      toast('先在「设置」里填写中转站地址和 Key', 'error');
      return goto('settings');
    }
    const d = state.draft;
    if (!d.prompt.trim() && !d.characters.some((c) => c.prompt.trim())) return toast('提示词是空的');
    if (!d.model.startsWith('nai-diffusion-5-')) {
      // V4.5 and V4 cannot read Chinese; warn before Anlas is spent
      const texts = [d.prompt, ...d.characters.filter((c) => c.enabled !== false).map((c) => c.prompt)].map((t) => t.replace(/__[^_\n]+?__/g, ''));
      const chinese = texts.join('，').match(/[\u3400-\u9fff][\u3400-\u9fff，、的]*/g);
      if (chinese) {
        const v = await choose(`提示词里有中文，${MODELS[d.model].name} 看不懂`, [
          { value: 'convert', label: '转成 tag（推荐）', hint: chinese.join(' ').slice(0, 60), icon: 'ri-translate' },
          { value: 'go', label: '仍然生成', hint: '中文部分会被忽略或画错', icon: 'ri-sparkling-2-fill' },
        ]);
        if (v === 'convert') return openAssistant(chinese.join('，'));
        if (v !== 'go') return;
      }
    }
    try {
      const built = await import('./nai.js').then((n) => n.buildRequest(d, store.helpers, { dryRun: true, seed: 1 }));
      if (built.request.parameters.v4_prompt.caption.base_caption.includes('__')) {
        // random tokens are checked at send time; nothing to do here
      }
      if (s.connection === 'official') {
        const e = await store.estimateDraft(d, count);
        if (s.confirmCost && e.anlas > 0) {
          const ok = await confirmDialog(
            `这次生成 ${count} 张，预计消耗 ${e.anlas} Anlas（每张 ${e.perImage}）。`,
            { title: '确认花费', ok: '生成' },
          );
          if (!ok) return;
        }
      }
    } catch (err) {
      return toast(err.message, 'error');
    }
    const seed = d.seedLocked && Number.isFinite(d.seed) ? d.seed : null;
    store.enqueue(d, count, seed, { start: start !== false });
    if (start === true && state.queuePaused) store.resumeQueue();
    if (state.queuePaused) toast(`已加入队列：${count} 张（暂停中，点「继续」开始）`);
    else toast(count > 1 || store.queueSummary().waiting > count ? `已加入队列：${count} 张` : '开始生成');
    el.querySelector('.scroll').scrollTo({ top: 0, behavior: 'smooth' });
  }

  // ---------- wiring ----------
  const renderAll = () => {
    renderHeader();
    renderSections();
    updateEstimate();
  };
  on('draft', () => {
    renderHeader();
    renderSections();
    updateEstimate();
  });
  on('subscription', () => {
    renderHeader();
    updateEstimate();
  });
  on('settings', (s) => {
    renderHeader();
    updateEstimate();
  });
  on('stage', () => {
    renderStage();
    renderStrip();
  });
  on('library', () => {
    renderStrip();
    if (state.stageId && !store.imageById(state.stageId)) renderStage();
  });
  on('queue', renderQueue);
  on('blur', () => {
    renderStage();
    renderStrip();
  });
  let blurSeen = `${state.settings.nsfwBlur}|${state.settings.nsfwMode}|${(state.settings.nsfwWords || []).join()}`;
  on('settings', () => {
    const now = `${state.settings.nsfwBlur}|${state.settings.nsfwMode}|${(state.settings.nsfwWords || []).join()}`;
    if (now === blurSeen) return;
    blurSeen = now;
    renderStage();
    renderStrip();
  });
  on('job-error', ({ error }) => toast(error.message, 'error'));
  on('materials', () => {});

  // typing in editors changes the draft silently; refresh the estimate occasionally
  el.addEventListener('input', () => updateEstimate());

  renderAll();
  renderStage();
  renderStrip();
  renderQueue();

  return { el, addReference, onShow: renderStrip };
}

/** Reads a PNG file and offers to load it into the workbench. */
export async function loadImageFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return loadImageBytes(bytes, file.name);
}

export async function loadImageBytes(bytes, name = '') {
  // a WebP (or other format) is redrawn as PNG with its alpha intact, so hidden NovelAI info survives
  if (!isPngBytes(bytes)) bytes = await toPngBytes(bytes);
  const info = await readPngDeep(bytes);
  const draft = info && metaToDraft(info);
  if (!draft) {
    toast('这张图里没有 NovelAI 生成信息（可能被压缩过）', 'error');
    return;
  }
  const v = await choose('读到了生成信息', [
    { value: 'load', label: '载入工作台', hint: `${MODELS[draft.model].name} · ${draft.width}×${draft.height} · ${draft.characters.length} 个角色`, icon: 'ri-edit-box-line' },
    { value: 'both', label: '载入并存进图库', icon: 'ri-gallery-upload-line' },
    { value: 'save', label: '只存进图库', icon: 'ri-save-3-line' },
  ]);
  if (!v) return;
  if (v === 'save' || v === 'both') {
    const rec = await store.addImage(bytes, { source: 'import', name: name.replace(/\.(png|webp|jpe?g)$/i, '') });
    if (v === 'save') toast('已存进图库');
    store.setStage(rec.id);
  }
  if (v === 'load' || v === 'both') {
    const vibes = await embeddedVibeRefs(info.comment, draft.model).catch(() => []);
    if (vibes.length) draft.vibes = vibes;
    replaceDraft({ ...draft, seedLocked: false });
    emit('navigate', 'workbench');
    toast(vibes.length ? `已载入工作台，也带上了图里的 ${vibes.length} 个 Vibe（已存进 Vibe 库）` : '已载入工作台');
  }
}
