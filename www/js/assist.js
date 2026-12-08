// Writing assistant: turns a Chinese description into tags.
// Offline it splits the sentence with the built-in phrase table and dictionary.
// With an OpenAI-compatible chat API configured it asks a language model, then checks every
// tag against the dictionary and lets the model repair the ones that are not real tags.
import { h, icon, btn, sheet, toast } from './ui.js';
import * as dict from './dict.js';
import { state, setDraft, emit } from './store.js';
import { request } from './native.js';
import { MODELS } from './models.js';
import { promptTags, normTag } from './prompt.js';

export class AiError extends Error {}

// ---------- API ----------

export function aiConfigured(s = state.settings) {
  return !!(s.aiUrl && s.aiKey && s.aiModel);
}

/** Accepts a base URL (with or without /v1) or a full /chat/completions URL. */
export function aiEndpoint(url, path = '/chat/completions') {
  let u = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+/i.test(u) || /[?#]/.test(u)) throw new AiError('AI 接口地址要以 https:// 开头，不能带 ? 或 #');
  u = u.replace(/\/chat\/completions$/i, '').replace(/\/models$/i, '');
  return u + path;
}

function httpError(status, body, key) {
  let reason = '';
  try {
    const j = JSON.parse(new TextDecoder().decode(body));
    reason = j?.error?.message ?? j?.message ?? (typeof j?.error === 'string' ? j.error : '') ?? '';
  } catch {}
  reason = String(reason || '').split(key).join('[redacted]').slice(0, 200);
  const tail = reason ? `：${reason}` : '';
  if (status === 401 || status === 403) return `AI 服务拒绝了 Key${tail}`;
  if (status === 402) return `AI 服务余额不足${tail}`;
  if (status === 404) return `AI 接口地址或模型名不对${tail}`;
  if (status === 429) return `AI 服务请求太频繁或额度用完${tail}`;
  if (status >= 500) return `AI 服务出错（HTTP ${status}）${tail}`;
  return `AI 服务拒绝了请求（HTTP ${status}）${tail}`;
}

async function call(method, path, body, { signal, timeout = 90000 } = {}) {
  const s = state.settings;
  if (!s.aiUrl || !s.aiKey) throw new AiError('还没有填 AI 助手的接口地址和 Key');
  const key = s.aiKey.trim();
  let res;
  try {
    res = await request({
      method,
      url: aiEndpoint(s.aiUrl, path),
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : null,
      timeout,
      signal,
    });
  } catch (e) {
    if (e instanceof AiError) throw e;
    if (e.aborted) throw new AiError('已取消');
    throw new AiError(`连不上 AI 服务，请检查网络和接口地址（${e.message}）`);
  }
  if (res.status < 200 || res.status >= 300) throw new AiError(httpError(res.status, res.body, key));
  try {
    return JSON.parse(new TextDecoder().decode(res.body));
  } catch {
    throw new AiError('AI 服务返回的不是 JSON，接口地址可能不对');
  }
}

export async function listModels() {
  const data = await call('GET', '/models', null, { timeout: 30000 });
  const list = (Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : []).map((m) => m?.id).filter((id) => typeof id === 'string');
  if (!list.length) throw new AiError('这个服务没有返回模型列表，请手动填写模型名');
  return list.sort();
}

export async function chat(messages, opts = {}) {
  if (!state.settings.aiModel) throw new AiError('还没有填 AI 模型名');
  const data = await call('POST', '/chat/completions', { model: state.settings.aiModel.trim(), messages, temperature: 0.3, stream: false }, opts);
  let content = data?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) content = content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
  if (typeof content !== 'string' || !content.trim()) {
    const refusal = data?.choices?.[0]?.message?.refusal;
    throw new AiError(refusal ? `AI 拒绝回答：${String(refusal).slice(0, 120)}` : 'AI 没有返回内容，可以重试或换一个模型');
  }
  return content;
}

/** Pulls the JSON object out of a model reply (tolerates code fences and thinking blocks). */
export function parseJson(text) {
  const cleaned = String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?/gi, '');
  const a = cleaned.indexOf('{');
  const b = cleaned.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(cleaned.slice(a, b + 1));
  } catch {
    return null;
  }
}

// ---------- conversion ----------

const QUALITY = new Set(
  'masterpiece,best quality,amazing quality,great quality,normal quality,high quality,very aesthetic,aesthetic,absurdres,highres,ultra detailed,extremely detailed,8k,4k,hd,detailed,highly detailed,official art,illustration,anime,no text'.split(','),
);
const COUNT_TAG = /^(?:\d\+?(?:girl|boy|other)s?|solo|multiple (?:girls|boys))$/;

function cleanTag(raw) {
  let t = String(raw ?? '')
    .replace(/^-?\d*\.?\d+::|::$/g, '')
    .replace(/[{}[\]]/g, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (t.length > 80) t = '';
  return t;
}

function makeItem(text, extra = {}) {
  const known = dict.hasTag(text) || dict.isPhraseTag(text) || COUNT_TAG.test(text);
  return { text, cn: dict.translate(text), status: known ? 'ok' : 'unknown', selected: known, ...extra };
}

function toItems(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const t = cleanTag(raw);
    if (!t || QUALITY.has(t) || seen.has(t)) continue;
    seen.add(t);
    out.push(makeItem(t));
  }
  return out;
}

/** Offline conversion. */
export function offlineConvert(text) {
  const { items, unknown } = dict.segment(text);
  const list = [];
  for (const it of items) for (const t of it.tags) list.push({ ...makeItem(t), status: 'ok', selected: true, from: it.src });
  return {
    source: 'offline',
    groups: list.length ? [{ key: 'base', title: '基础提示词', items: list }] : [],
    sentence: '',
    unknown,
  };
}

function systemPrompt(v5) {
  return `You turn a Chinese description of an anime-style illustration into Danbooru tags for the NovelAI Diffusion image model.

Rules:
- Use only real Danbooru tags, lowercase English, words separated by spaces ("long hair", "looking at viewer"). Never invent a tag. If no tag exists for an idea, pick the closest real tags instead.
- Split compound ideas into separate tags (黑长直 → "black hair", "long hair", "straight hair").
- No quality tags (masterpiece, best quality, ...), no weights or brackets, no artist names unless the user names an artist.
- "base": start with the subject count ("1girl", "2girls", "1boy", "solo", "no humans"), then tags that apply to the whole picture: framing and camera angle, place, time, weather, lighting, style.
- One character: put their hair, eyes, clothing, expression and pose into "base" too, and leave "characters" empty.
- Two or more characters: give each one an entry in "characters" with their own hair, eyes, clothing, expression and pose, and keep "base" for the count, the shared action and the scene. "name" is a short Chinese label such as "红发女孩".
- A named character from an anime or game: use the Danbooru character tag ("frieren", "nahida (genshin impact)") only if you are sure of it.
- "negative": only what the user explicitly says they do not want. Usually empty.
- "sentence": ${v5 ? 'one short English sentence, only when tags cannot express a spatial relation or an interaction; otherwise ""' : 'always ""'}.
- Stay faithful: do not add details the user did not ask for. Usually 6 to 30 tags in total.

Reply with JSON only, in this shape:
{"base": ["..."], "characters": [{"name": "...", "tags": ["..."]}], "negative": ["..."], "sentence": ""}`;
}

/**
 * AI conversion in up to two rounds: write tags, then repair those the dictionary does not know.
 * onStep(text) reports progress.
 */
export async function aiConvert(text, { model = state.draft.model, onStep = () => {}, signal } = {}) {
  await dict.load();
  const v5 = model.startsWith('nai-diffusion-5-');
  onStep('正在理解描述…');
  const reply = await chat(
    [
      { role: 'system', content: systemPrompt(v5) },
      { role: 'user', content: `目标模型：${MODELS[model]?.name || model}\n描述：${text}` },
    ],
    { signal },
  );
  const data = parseJson(reply);
  if (!data || typeof data !== 'object') throw new AiError('AI 返回的内容看不懂，可以重试或换一个模型');
  const groups = [];
  const base = toItems(data.base);
  if (base.length) groups.push({ key: 'base', title: '基础提示词', items: base });
  (Array.isArray(data.characters) ? data.characters : []).slice(0, 8).forEach((c, i) => {
    const items = toItems(c?.tags);
    if (items.length) groups.push({ key: 'char', title: `角色：${String(c?.name || `角色 ${i + 1}`).slice(0, 20)}`, name: String(c?.name || `角色 ${i + 1}`).slice(0, 20), items });
  });
  const negative = toItems(data.negative);
  if (negative.length) groups.push({ key: 'negative', title: '负面提示词', items: negative });
  if (!groups.length) throw new AiError('AI 没有给出任何 tag，可以把描述写具体一点再试');
  const sentence = v5 && typeof data.sentence === 'string' ? data.sentence.trim().slice(0, 300) : '';

  // ---- check against the dictionary and repair ----
  const all = groups.flatMap((g) => g.items);
  const unknown = all.filter((it) => it.status === 'unknown').slice(0, 14);
  onStep(`核对了 ${all.length} 个 tag，${unknown.length ? `有 ${unknown.length} 个词典里没有，正在修正…` : '全部在词典里'}`);
  let repaired = 0;
  if (unknown.length) {
    const table = unknown.map((it) => ({ tag: it.text, candidates: dict.candidates(it.text, 8) }));
    try {
      const fixReply = await chat(
        [
          {
            role: 'system',
            content: `Some tags written for a NovelAI prompt are not in the Danbooru tag dictionary. For each one decide:
- "use": one or more of its listed candidates that together express what the description meant (prefer this),
- "keep": it is a real Danbooru tag or a proper name that the dictionary simply lacks,
- "drop": it adds nothing.
Only choose from the listed candidates. Reply with JSON only: {"fixes": [{"tag": "...", "action": "use" | "keep" | "drop", "use": ["candidate", ...]}]}`,
          },
          {
            role: 'user',
            content: `描述：${text}\n\n${JSON.stringify(table.map((r) => ({ tag: r.tag, candidates: r.candidates.map((c) => `${c.tag.replace(/_/g, ' ')}${c.cn ? `（${c.cn}）` : ''}`) })))}`,
          },
        ],
        { signal },
      );
      const fixes = parseJson(fixReply)?.fixes;
      for (const fix of Array.isArray(fixes) ? fixes : []) {
        const row = table.find((r) => r.tag === cleanTag(fix?.tag));
        if (!row) continue;
        const allowed = new Set(row.candidates.map((c) => c.tag.replace(/_/g, ' ')));
        for (const g of groups) {
          const at = g.items.findIndex((it) => it.text === row.tag && it.status === 'unknown');
          if (at < 0) continue;
          if (fix.action === 'drop') g.items.splice(at, 1);
          else if (fix.action === 'keep') Object.assign(g.items[at], { status: 'kept', selected: true });
          else {
            const picks = (Array.isArray(fix.use) ? fix.use : [fix.use]).map((u) => cleanTag(String(u ?? '').replace(/（.*$/, ''))).filter((u) => allowed.has(u));
            if (!picks.length) continue;
            const have = new Set(g.items.map((it) => it.text));
            const fresh = picks.filter((p) => !have.has(p)).map((p) => ({ ...makeItem(p), status: 'fixed', selected: true, from: row.tag }));
            g.items.splice(at, 1, ...fresh);
          }
          repaired++;
        }
      }
    } catch (e) {
      if (e.message === '已取消') throw e;
      // the first answer is still usable; unknown tags stay flagged
    }
  }
  return {
    source: 'ai',
    groups: groups.filter((g) => g.items.length),
    sentence,
    unknown: [],
    stats: { total: all.length, unknown: unknown.length, repaired },
  };
}

// ---------- applying to the draft ----------

const joinTags = (existing, tags) => {
  const have = new Set(promptTags(existing));
  const fresh = tags.filter((t) => !have.has(normTag(t)));
  return [String(existing || '').trim().replace(/[,，]\s*$/, ''), ...fresh].filter(Boolean).join(', ');
};

export function applyResult(result, mode = 'append') {
  const d = state.draft;
  const caps = MODELS[d.model];
  const picked = (g) => g.items.filter((it) => it.selected).map((it) => it.text);
  let prompt = mode === 'replace' ? '' : d.prompt;
  let negative = d.negative;
  let characters = structuredClone(d.characters);
  const charGroups = result.groups.filter((g) => g.key === 'char' && picked(g).length);
  if (mode === 'replace' && charGroups.length) characters = [];
  const cells = ['B3', 'D3', 'C3', 'A3', 'E3', 'C2'];
  let overflow = 0;
  let ci = 0;
  for (const g of result.groups) {
    const tags = picked(g);
    if (!tags.length) continue;
    if (g.key === 'base') prompt = joinTags(prompt, tags);
    else if (g.key === 'negative') negative = joinTags(negative, tags);
    else {
      const slot = mode === 'replace' ? characters.length : ci;
      if (characters[slot] && mode !== 'replace') characters[slot].prompt = joinTags(characters[slot].prompt, tags);
      else if (characters.length < caps.maxCharacters)
        characters.push({ id: 'c' + Date.now().toString(36) + characters.length, name: g.name || `角色 ${characters.length + 1}`, prompt: tags.join(', '), negative: '', pos: cells[characters.length % cells.length], enabled: true });
      else {
        prompt = joinTags(prompt, tags);
        overflow++;
      }
      ci++;
    }
  }
  if (result.sentence && result.sentenceSelected !== false) prompt = [prompt, result.sentence].filter(Boolean).join(', ');
  // replacing the prompt wholesale makes the last 快速套用 record meaningless for this draft
  setDraft({ prompt, negative, characters, ...(mode === 'replace' ? { quickApplyId: null } : {}) });
  return { overflow };
}

// ---------- UI ----------

let lastText = '';

export function openAssistant(initial) {
  let result = null;
  let mode = 'append';
  let busy = null;
  const input = h('textarea.input.as-input', {
    rows: 4,
    value: initial ?? lastText,
    placeholder: '用中文描述想要的画面，比如：\n夕阳下，黑长直的女孩穿着水手服在窗边回头笑',
  });
  const status = h('div.as-status');
  const out = h('div.as-results');
  const aiBtn = btn('AI 转换', () => run('ai'), { cls: 'primary', iconName: 'ri-sparkling-2-fill' });
  const offBtn = btn('离线拆词', () => run('offline'), { cls: 'ghost', iconName: 'ri-scissors-cut-line' });
  const configured = aiConfigured();
  const s = sheet({
    title: '中文写提示词',
    full: true,
    content: h(
      'div.assistant',
      {},
      input,
      h('div.as-buttons', {}, configured ? aiBtn : null, offBtn),
      configured
        ? null
        : h(
            'div.as-tip',
            {},
            icon('ri-information-line'),
            h('span', {}, '离线拆词认常见说法。想让它听懂口语和复杂描述，可以在设置里接一个 AI 模型。'),
            h('button.link-btn', {
              type: 'button',
              onclick: () => {
                s.close();
                emit('navigate', 'settings');
              },
            }, '去设置'),
          ),
      status,
      out,
    ),
    actions: [
      { label: '追加到提示词', cls: 'primary', icon: 'ri-add-line', onClick: () => finish('append'), disabled: true },
      { label: '替换提示词', cls: 'ghost', icon: 'ri-exchange-line', onClick: () => finish('replace'), disabled: true },
    ],
    onClose: () => {
      lastText = input.value;
      busy?.abort();
    },
  });
  const actionButtons = () => [...s.panel.querySelectorAll('.sheet-actions .btn')];

  function setBusy(on) {
    aiBtn.disabled = offBtn.disabled = on;
    status.classList.toggle('busy', on);
  }

  async function run(kind) {
    const text = input.value.trim();
    if (!text) return toast('先写点描述');
    lastText = text;
    input.blur();
    if (kind === 'offline') {
      await dict.load();
      result = offlineConvert(text);
      status.textContent = result.groups.length ? '离线拆词结果，点一下可以取消某个 tag。' : '';
      render();
      return;
    }
    busy = new AbortController();
    setBusy(true);
    try {
      result = await aiConvert(text, { onStep: (t) => (status.textContent = t), signal: busy.signal });
      const st = result.stats;
      status.textContent = `共 ${result.groups.reduce((n, g) => n + g.items.length, 0)} 个 tag${st.repaired ? `，修正了 ${st.repaired} 个` : ''}。点一下可以取消或选上。`;
      render();
    } catch (e) {
      if (e.message !== '已取消') {
        status.textContent = e.message;
        toast(e.message, 'error');
      }
    } finally {
      busy = null;
      setBusy(false);
    }
  }

  function chip(it) {
    const el = h(
      'button.chip.as-chip' + (it.selected ? '' : '.off') + (it.status === 'unknown' || it.status === 'kept' ? '.unsure' : it.status === 'fixed' ? '.fixed' : ''),
      {
        type: 'button',
        onclick: () => {
          it.selected = !it.selected;
          el.classList.toggle('off', !it.selected);
          sync();
        },
      },
      h('span.chip-main', {}, it.text),
      h(
        'span.chip-sub',
        {},
        it.status === 'unknown' ? '词典里没有，可能不认识' : it.status === 'kept' ? 'AI 认为可用，词典里没有' : it.status === 'fixed' ? `${it.cn || ''}　由「${it.from}」修正` : it.cn || '',
      ),
    );
    return el;
  }

  function render() {
    out.replaceChildren();
    if (!result) return;
    if (!result.groups.length) {
      out.append(h('div.empty', {}, icon('ri-question-line'), h('div', {}, '没有认出可以转成 tag 的内容'), h('div.help', {}, configured ? '可以换个说法，或者试试 AI 转换。' : '可以换个说法，比如把长句拆成几个短词。')));
    }
    for (const g of result.groups) out.append(h('div.as-group', {}, h('div.as-group-title', {}, g.title), h('div.chips', {}, g.items.map(chip))));
    if (result.sentence) {
      result.sentenceSelected = true;
      const el = h(
        'button.chip.as-chip.sentence',
        {
          type: 'button',
          onclick: () => {
            result.sentenceSelected = !result.sentenceSelected;
            el.classList.toggle('off', !result.sentenceSelected);
          },
        },
        h('span.chip-main', {}, result.sentence),
        h('span.chip-sub', {}, 'V5 可以直接理解的补充句子'),
      );
      out.append(h('div.as-group', {}, h('div.as-group-title', {}, '补充句子'), el));
    }
    if (result.unknown?.length)
      out.append(h('div.as-miss', {}, icon('ri-error-warning-line'), h('span', {}, `没认出：${result.unknown.join('、')}`, h('small', {}, configured ? '　可以换个说法，或用 AI 转换' : '　可以换个说法'))));
    sync();
  }

  function sync() {
    const any = !!result && (result.groups.some((g) => g.items.some((it) => it.selected)) || !!result.sentence);
    for (const b of actionButtons()) b.disabled = !any;
  }

  function finish(how) {
    if (!result) return false;
    mode = how;
    const { overflow } = applyResult(result, mode);
    toast(overflow ? '角色数量超过上限，多出来的并进了基础提示词' : mode === 'replace' ? '已替换提示词' : '已加入提示词');
    emit('navigate', 'workbench');
  }

  setTimeout(() => {
    if (!input.value) input.focus();
  }, 300);
  return s;
}
