// Settings: account / relay, generation, appearance, data backup, about.
import { h, icon, iconBtn, btn, sheet, toast, choose, confirmDialog, segmented, toggle, field, slider, rangeControl } from './ui.js';
import { THEMES, ACCENTS, DEFAULT_CUSTOM_BG, palette, applyTheme, normalizeHex, hexToHsl, hslToHex, isDark, setBackgroundImage, clearBackgroundImage, backgroundThumbUrl } from './theme.js';
import * as store from './store.js';
import { state, on, saveSettings, emit } from './store.js';
import * as db from './db.js';
import * as dict from './dict.js';
import { TIER_NAMES, relayEndpoints } from './nai.js';
import { saveLargeFile, pickFiles, openUrl, appVersion, isNative } from './native.js';
import { Zip, ZipPassThrough, Unzip, UnzipInflate, UnzipPassThrough, strToU8, strFromU8 } from '../lib/fflate.js';
import { makeThumb } from './nai.js';
import { DEFAULT_NSFW_TAGS, nsfwWords, normalizeNsfwWord } from './nsfw.js';
import { referencedKeys, suspendCleanup } from './storage.js';
import { listModels, chat, aiEndpoint } from './assist.js';
import { usage as storageUsage, maintain, formatBytes } from './storage.js';

const RELAY_PRESETS = [
  { name: 'TaleAPI', address: 'https://api.taleapi.asia/v1/ai/generate-image', note: '文生图、图生图、局部重绘；只能用免费档（≤1MP、28 步），没有 Vibe 编码和放大' },
  { name: 'hamubox', address: 'https://api.hamubox.com/v1/novelai', note: '文生图、图生图等都能用' },
  { name: '小忆API开放平台', address: 'https://api.chr1.com', note: '文生图、图生图等都能用' },
];

export function settingsView() {
  const el = h('div.view.settings');
  const body = h('div.settings-body');
  el.append(h('header.topbar', {}, h('div.topbar-title', {}, '设置')), h('div.scroll', {}, body, h('div.bottom-space')));

  function blurCard() {
    const s = state.settings;
    const words = nsfwWords();
    return h(
      'section.card.blur-card',
      {},
      h('div.card-title', {}, icon('ri-eye-off-line'), '敏感图片'),
      field(
        '模糊敏感图片',
        toggle(!!s.nsfwBlur, async (v) => {
          await saveSettings({ nsfwBlur: v });
          render();
        }),
        '只影响显示；保存、分享、备份的都是原图。开着时，图库顶部的眼睛按钮可以暂时全部显示。',
      ),
      s.nsfwBlur
        ? field('模糊哪些', segmented([['nsfw', '只模糊 NSFW'], ['all', '全部模糊']], s.nsfwMode || 'nsfw', async (v) => {
            await saveSettings({ nsfwMode: v });
            render();
          }, { small: true }), s.nsfwMode === 'all' ? '所有图片都模糊，点一下才显示。' : '提示词里有敏感词的图会模糊；判断错了可以在大图的「更多」里改。')
        : null,
      s.nsfwBlur && s.nsfwMode !== 'all'
        ? field('敏感词', btn(`编辑（${words.length} 个${s.nsfwWords ? '，改过' : ''}）`, () => editWords(), { cls: 'ghost small' }))
        : null,
    );
  }

  function editWords() {
    const ta = h('textarea.input', { rows: 8, value: nsfwWords().join(', ') });
    sheet({
      title: '敏感词',
      content: h('div', {}, h('p.help', {}, '用逗号或换行分开。提示词里出现任何一个（大小写、下划线、括号都不影响）就算敏感图；权重是负数的不算。'), ta),
      actions: [
        { label: '恢复默认', cls: 'ghost', onClick: async () => {
          await saveSettings({ nsfwWords: null });
          render();
          toast('已恢复默认敏感词');
        } },
        { label: '保存', cls: 'primary', onClick: async () => {
          const list = [...new Set(ta.value.split(/[,，\n]/).map((w) => w.trim()).filter((w) => normalizeNsfwWord(w)))];
          const same = list.join('|') === DEFAULT_NSFW_TAGS.join('|');
          await saveSettings({ nsfwWords: same ? null : list });
          render();
          toast(`已保存 ${list.length} 个敏感词`);
        } },
      ],
    });
  }

  function render() {
    const s = state.settings;
    const sub = state.subscription;
    const token = h('input.input.mono', { type: 'password', value: s.token, placeholder: 'pst-…', autocomplete: 'off', spellcheck: false });
    token.addEventListener('change', () => saveSettings({ token: token.value.trim() }));
    const relayUrl = h('input.input.mono', { type: 'url', value: s.relayUrl, placeholder: 'https://…', autocomplete: 'off', spellcheck: false });
    relayUrl.addEventListener('change', () => {
      try {
        if (relayUrl.value.trim()) relayEndpoints(relayUrl.value);
        saveSettings({ relayUrl: relayUrl.value.trim() });
      } catch (e) {
        toast(e.message, 'error');
      }
    });
    const relayKey = h('input.input.mono', { type: 'password', value: s.relayKey, placeholder: '中转站 Key', autocomplete: 'off', spellcheck: false });
    relayKey.addEventListener('change', () => saveSettings({ relayKey: relayKey.value.trim() }));
    const eye = (input) =>
      iconBtn('ri-eye-line', (e) => {
        input.type = input.type === 'password' ? 'text' : 'password';
        e.currentTarget.querySelector('i').className = input.type === 'password' ? 'ri-eye-line' : 'ri-eye-off-line';
      }, { title: '显示' });

    body.replaceChildren(
      h(
        'section.card',
        {},
        h('div.card-title', {}, icon('ri-plug-line'), '连接'),
        field('方式', segmented([['official', 'NovelAI 官方'], ['relay', '中转站']], s.connection, (v) => saveSettings({ connection: v }).then(render), { small: true })),
        s.connection === 'official'
          ? [
              h('div.field', {}, h('label', {}, '持久令牌（Persistent API Token）'), h('div.input-row', {}, token, eye(token))),
              h('p.help', {}, '在 novelai.net 网页版 → 用户设置 → 账户 → 获取持久 API 令牌。令牌只存在这台手机上。'),
              h(
                'div.conn-status',
                {},
                sub
                  ? h('div', {}, h('b', {}, `${TIER_NAMES[sub.tier] || '未知档位'}`), sub.active ? '' : '（订阅未生效）', ` · Anlas ${sub.anlas}`)
                  : h('div.muted', {}, '还没有测试连接'),
                btn('测试连接', async (e) => {
                  const b = e.currentTarget;
                  await saveSettings({ token: token.value.trim() });
                  b.disabled = true;
                  try {
                    const r = await store.refreshSubscription();
                    toast(`连接成功：${TIER_NAMES[r.tier] || ''}，Anlas ${r.anlas}`);
                    render();
                  } catch (err) {
                    toast(err.message, 'error');
                  } finally {
                    b.disabled = false;
                  }
                }, { cls: 'ghost small', iconName: 'ri-wifi-line' }),
              ),
              btn('打开 NovelAI 网站', () => openUrl('https://novelai.net/image'), { cls: 'link small', iconName: 'ri-external-link-line' }),
            ]
          : [
              h('div.field', {}, h('label', {}, '中转站地址'), relayUrl),
              h(
                'div.preset-list',
                {},
                RELAY_PRESETS.map((p) =>
                  h('button.preset' + (s.relayUrl === p.address ? '.active' : ''), {
                    type: 'button',
                    onclick: () => {
                      relayUrl.value = p.address;
                      saveSettings({ relayUrl: p.address }).then(render);
                    },
                  }, h('b', {}, p.name), h('small', {}, p.note)),
                ),
              ),
              h('div.field', {}, h('label', {}, 'Key'), h('div.input-row', {}, relayKey, eye(relayKey))),
              h('p.help', {}, '中转站是第三方服务，额度和可用功能以中转站为准；它能看到你发送的提示词和图片。Vibe 编码要看中转站是否支持；导演工具不可用。'),
            ],
      ),
      aiCard(render, eye),
      h(
        'section.card',
        {},
        h('div.card-title', {}, icon('ri-sparkling-2-line'), '生成'),
        field('花费 Anlas 前确认', toggle(s.confirmCost, (v) => saveSettings({ confirmCost: v }))),
        field('生成时保持屏幕常亮', toggle(s.keepAwake, (v) => saveSettings({ keepAwake: v })), '切到后台时系统可能暂停排队中的下一张。'),
      ),
      h(
        'section.card',
        {},
        h('div.card-title', {}, icon('ri-palette-line'), '外观'),
        themeSection(render),
        field('提示词默认显示', segmented([['chips', 'Tag'], ['text', '文本']], s.promptMode, (v) => saveSettings({ promptMode: v }), { small: true }), '每个提示词框右上角可以单独切换；改这里会让所有框恢复成默认。'),
        field('显示中文译文', toggle(s.showTranslation, (v) => saveSettings({ showTranslation: v }))),
        field('Tag 按分类着色', toggle(s.tagColors !== false, (v) => saveSettings({ tagColors: v })), '服装、动作、环境等各用一种颜色；框下面的分类点一下，只突出这一类。'),
        field('联网查 Danbooru', toggle(s.danbooru !== false, (v) => saveSettings({ danbooru: v })), '词典里没有的 Tag 可以去 Danbooru 查是画师、角色还是作品，以及有多少张图；联想里也能联网搜（中文、日文名也行）。只发送 Tag 名字，不需要登录。'),
      ),
      blurCard(),
      dataCard(),
      h(
        'section.card',
        {},
        h('div.card-title', {}, icon('ri-information-line'), '关于'),
        h('div.about', {},
          h('p', {}, `NAI 工作台 ${appVersion()}（安卓版）`),
          h('p.help', {}, '参考 NovelAI Prompt Studio（作者 LBEILC，GPL-3.0）的功能与接口做法，为手机重新编写；本应用同样按 GPL-3.0 发布。与 NovelAI 官方无关。'),
          h('p.help', {}, '内置中文 Tag 词典派生自 SuzumiyaAkizuki 的 DanbooruSearchOnline（GPL-3.0）。图标 RemixIcon（Apache-2.0），压缩库 fflate（MIT）。'),
          h('div.about-links', {},
            btn('原项目', () => openUrl('https://github.com/LBEILC/NovelAIPromptStudio'), { cls: 'link small', iconName: 'ri-github-line' }),
            btn('词典来源', () => openUrl('https://github.com/SuzumiyaAkizuki/DanbooruSearchOnline'), { cls: 'link small', iconName: 'ri-book-2-line' }),
          ),
        ),
      ),
    );
    updateUsage();
  }

  function aiCard(rerender, eye) {
    const s = state.settings;
    const url = h('input.input.mono', { type: 'url', value: s.aiUrl, placeholder: 'https://api.deepseek.com', autocomplete: 'off', spellcheck: false });
    const key = h('input.input.mono', { type: 'password', value: s.aiKey, placeholder: 'sk-…', autocomplete: 'off', spellcheck: false });
    const model = h('input.input.mono', { type: 'text', value: s.aiModel, placeholder: '点右边获取，或手动填写', autocomplete: 'off', spellcheck: false, autocapitalize: 'off' });
    const save = async () => {
      if (url.value.trim()) aiEndpoint(url.value); // throws on a bad address
      await saveSettings({ aiUrl: url.value.trim(), aiKey: key.value.trim(), aiModel: model.value.trim() });
    };
    const guarded = (fn) => async (e) => {
      const b = e.currentTarget;
      b.disabled = true;
      try {
        await save();
        await fn();
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        b.disabled = false;
      }
    };
    for (const el of [url, key, model]) el.addEventListener('change', () => save().catch((e) => toast(e.message, 'error')));
    return h(
      'section.card',
      {},
      h('div.card-title', {}, icon('ri-robot-2-line'), 'AI 助手（可选）'),
      h('p.help', {}, '接一个大模型后，「中文写提示词」可以听懂口语和复杂描述，并用内置词典核对每个 tag。不填也能用离线拆词。'),
      h('div.field', {}, h('label', {}, '接口地址（OpenAI 兼容格式）'), url),
      h(
        'div.preset-list',
        {},
        h('button.preset' + (s.aiUrl === 'https://api.deepseek.com' ? '.active' : ''), {
          type: 'button',
          onclick: () => {
            url.value = 'https://api.deepseek.com';
            save().then(rerender);
          },
        }, h('b', {}, 'DeepSeek'), h('small', {}, '填入地址 https://api.deepseek.com，Key 在 platform.deepseek.com 申请')),
      ),
      h('div.field', {}, h('label', {}, 'Key'), h('div.input-row', {}, key, eye(key))),
      h(
        'div.field',
        {},
        h('label', {}, '模型'),
        h(
          'div.input-row',
          {},
          model,
          btn('获取', guarded(async () => {
            const list = await listModels();
            const v = await choose('选择模型', list.map((id) => ({ value: id, label: id })), model.value);
            if (v) {
              model.value = v;
              await save();
            }
          }), { cls: 'ghost small' }),
        ),
      ),
      h(
        'div.conn-status',
        {},
        h('div.muted', {}, '填好三项后可以测试'),
        btn('测试', guarded(async () => {
          const reply = await chat([{ role: 'user', content: '只回复两个字母：OK' }], { timeout: 30000 });
          toast(`AI 助手可用（回复：${reply.trim().slice(0, 20)}）`);
        }), { cls: 'ghost small', iconName: 'ri-wifi-line' }),
      ),
      h('p.help', {}, '这是第三方服务：你写的描述会发给它，费用由它收取，有些模型会拒绝成人向内容。Key 只存在这台手机上，不会进备份。'),
    );
  }

  function themeSection(rerender) {
    const s = state.settings;
    const current = palette(s);
    const set = async (patch) => {
      await saveSettings(patch);
      rerender();
    };
    const card = (t) => {
      let swatch;
      if (t.id === 'auto')
        swatch = h('div.theme-swatch', { style: { background: 'linear-gradient(135deg, #121214 50%, #f5f4f0 50%)' } }, icon('ri-contrast-2-line'));
      else if (t.id === 'custom') {
        const bg = normalizeHex(s.customBg) || DEFAULT_CUSTOM_BG;
        swatch = h('div.theme-swatch', { style: { background: bg, color: isDark(bg) ? '#ececf1' : '#1d1c1a' } }, icon('ri-palette-line'));
      } else
        swatch = h(
          'div.theme-swatch',
          { style: { background: t.bg } },
          h('span.bar', { style: { background: t.dark ? '#ececf1' : '#1d1c1a' } }),
          h('span.dot', { style: { background: t.accent } }),
        );
      return h(
        'button.theme-card' + (s.theme === t.id ? '.active' : ''),
        {
          type: 'button',
          'data-theme-id': t.id,
          onclick: () => (t.id === 'custom' ? colorEditor('bg') : set({ theme: t.id })),
        },
        swatch,
        h('span', {}, t.name),
      );
    };
    const accentRow = h(
      'div.accent-row',
      {},
      h('button.accent-dot.follow' + (!normalizeHex(s.accent) ? '.active' : ''), { type: 'button', onclick: () => set({ accent: '' }) }, '跟随主题'),
      ...ACCENTS.map((c) =>
        h('button.accent-dot' + (normalizeHex(s.accent) === c ? '.active' : ''), { type: 'button', 'data-accent': c, style: { background: c }, 'aria-label': c, onclick: () => set({ accent: c }) }),
      ),
      h(
        'button.accent-dot' + (normalizeHex(s.accent) && !ACCENTS.includes(normalizeHex(s.accent)) ? '.active' : ''),
        { type: 'button', title: '自定义强调色', onclick: () => colorEditor('accent'), style: normalizeHex(s.accent) && !ACCENTS.includes(normalizeHex(s.accent)) ? { background: s.accent } : {} },
        icon('ri-add-line'),
      ),
    );
    const bgBox = h('div.bg-box');
    (async () => {
      const url = s.bgImage ? await backgroundThumbUrl() : '';
      const pick = async () => {
        const [f] = await pickFiles({ accept: 'image/*' });
        if (!f) return;
        try {
          toast('正在设置背景…');
          await setBackgroundImage(f);
          await set({ bgImage: true, bgDim: s.bgDim ?? 0.55, bgBlur: s.bgBlur ?? 0 });
          toast('背景已设置');
        } catch (e) {
          toast('这张图片读不出来：' + e.message, 'error');
        }
      };
      bgBox.replaceChildren(
        url
          ? h(
              'div',
              {},
              h(
                'div.bg-preview',
                {},
                h('img', { src: url, alt: '' }),
                h('div.btn-row', {}, btn('换一张', pick, { cls: 'ghost small', iconName: 'ri-image-edit-line' }), btn('移除', async () => {
                  await clearBackgroundImage();
                  await set({ bgImage: false });
                }, { cls: 'ghost small', iconName: 'ri-close-line' })),
              ),
              slider({ label: '遮罩浓度', min: 0, max: 0.9, step: 0.05, value: s.bgDim ?? 0.55, format: (v) => `${Math.round(v * 100)}%`, onChange: (v, end) => (end ? saveSettings({ bgDim: v }) : applyTheme({ bgDim: v })), help: '越高越接近主题底色，文字越清楚' }),
              slider({ label: '模糊', min: 0, max: 20, step: 1, value: s.bgBlur ?? 0, format: (v) => `${v}px`, onChange: (v, end) => (end ? saveSettings({ bgBlur: v }) : applyTheme({ bgBlur: v })) }),
            )
          : btn('从手机选一张图片', pick, { cls: 'ghost', iconName: 'ri-image-add-line' }),
      );
    })();
    return h(
      'div',
      {},
      h('div.field', {}, h('label', {}, '主题'), h('div.theme-grid', {}, THEMES.map(card))),
      h('div.field', {}, h('label', {}, '强调色'), accentRow),
      h('div.field', {}, h('label', {}, '背景图片'), bgBox, h('p.help', {}, '背景图片只保存在这台手机上，不会进备份。')),
    );

    /** Hue / saturation / lightness editor for the background or the accent colour, previewed live. */
    function colorEditor(which) {
      const start = which === 'bg' ? normalizeHex(s.customBg) || (s.theme === 'custom' ? DEFAULT_CUSTOM_BG : current.bg) : normalizeHex(s.accent) || current.accent;
      let [hue, sat, light] = hexToHsl(start);
      let hex = start;
      let saved = false;
      const previewBox = h('div.color-preview');
      const hexInput = h('input.input.mono', { type: 'text', value: hex, maxlength: 7, autocapitalize: 'off', spellcheck: false });
      const sliders = {};
      const paint = (from) => {
        if (from !== 'hex') {
          hex = hslToHex(hue, sat, light);
          hexInput.value = hex;
        }
        const bg = which === 'bg' ? hex : current.bg;
        const acc = which === 'accent' ? hex : current.accent;
        const dark = isDark(bg);
        previewBox.style.background = bg;
        previewBox.style.color = dark ? '#ececf1' : '#1d1c1a';
        previewBox.replaceChildren(h('span', {}, '文字'), h('span', { style: { background: acc, color: '#fff' } }, '按钮'));
        applyTheme(which === 'bg' ? { theme: 'custom', customBg: hex } : { accent: hex });
      };
      const mk = (key, label, max, get, setV) => {
        sliders[key] = rangeControl({ min: 0, max, step: 1, value: get(), buttons: true, onInput: (v) => {
          setV(v);
          paint();
        } });
        return h('div.field', {}, h('div.field-row', {}, h('label', {}, label)), sliders[key]);
      };
      hexInput.addEventListener('input', () => {
        const n = normalizeHex(hexInput.value);
        if (!n || hexInput.value.replace('#', '').length !== 6) return;
        hex = n;
        [hue, sat, light] = hexToHsl(n);
        sliders.h.setValue(hue);
        sliders.s.setValue(sat);
        sliders.l.setValue(light);
        paint('hex');
      });
      sheet({
        title: which === 'bg' ? '自定义背景颜色' : '自定义强调色',
        content: h(
          'div',
          {},
          previewBox,
          mk('h', '色相', 360, () => hue, (v) => (hue = v)),
          mk('s', '饱和度', 100, () => sat, (v) => (sat = v)),
          mk('l', '亮度', 100, () => light, (v) => (light = v)),
          field('HEX', hexInput),
          which === 'bg' ? h('p.help', {}, '亮度低于一定程度时自动用深色模式的文字和卡片，否则用浅色。') : null,
        ),
        actions: [
          { label: '取消', cls: 'ghost' },
          {
            label: '使用',
            cls: 'primary',
            onClick: async () => {
              saved = true;
              await set(which === 'bg' ? { theme: 'custom', customBg: hex } : { accent: hex });
            },
          },
        ],
        onClose: () => {
          if (!saved) applyTheme();
        },
      });
      paint();
    }
  }

  const usage = h('div.storage-usage');
  let usageBusy = false;
  async function updateUsage() {
    if (usageBusy) return;
    usageBusy = true;
    try {
      const u = await storageUsage();
      const row = (label, value, hint) => h('div.su-row', {}, h('span', {}, label), h('b', {}, value), hint ? h('small', {}, hint) : null);
      usage.replaceChildren(
        h('div.su-total', {}, h('span', {}, '应用共占用'), h('b', {}, u.total != null ? formatBytes(u.total) : '—'), u.quota ? h('small', {}, `可用约 ${formatBytes(u.quota)}`) : null),
        row('原图', `${u.original.count} 张 · ${formatBytes(u.original.bytes)}`),
        row('已压缩', `${u.compressed.count} 张 · ${formatBytes(u.compressed.bytes)}`, u.compressed.count ? `压缩前 ${formatBytes(u.compressed.before)}` : ''),
        row('回收站', `${u.trash.count} 张 · ${formatBytes(u.trash.bytes)}`),
        row('参考图和 Vibe 缓存', formatBytes(u.refs.bytes + u.vibes.bytes)),
      );
      usage.dataset.compressible = String(u.compressible.count);
      usage.dataset.compressibleBytes = String(u.compressible.bytes);
    } catch (e) {
      usage.textContent = '无法读取用量：' + e.message;
    } finally {
      usageBusy = false;
    }
  }

  function dataCard() {
    const s = state.settings;
    const trash = state.images.filter((i) => i.trashed).length;
    const tidy = async (e, all) => {
      const b = e.currentTarget;
      if (all) {
        const n = Number(usage.dataset.compressible || 0);
        const bytes = Number(usage.dataset.compressibleBytes || 0);
        if (!n) return toast(s.storeKeepFavorites !== false ? '没有可以压缩的图了（收藏的图保留原图）' : '没有可以压缩的图了');
        const ok = await confirmDialog(
          `把 ${n} 张原图（${formatBytes(bytes)}）压缩成高质量 WebP，预计能省下约 ${formatBytes(bytes * 0.85)}。生成信息会保留，但压缩不能撤销。${s.storeKeepFavorites !== false ? '收藏的图不动。' : ''}`,
          { title: '压缩全部', ok: '压缩' },
        );
        if (!ok) return;
      }
      b.disabled = true;
      try {
        const r = await maintain({
          all,
          foreground: true,
          onProgress: (i, n) => {
            if (i % 5 === 0 || i === n) toast(`正在压缩 ${i} / ${n}`);
          },
        });
        const parts = [];
        if (r.compressed) parts.push(`压缩了 ${r.compressed} 张`);
        if (r.trash) parts.push(`清掉回收站里过期的 ${r.trash} 张`);
        if (r.orphans) parts.push(`删掉 ${r.orphans} 份没用的参考数据`);
        toast(parts.length ? `${parts.join('，')}，释放约 ${formatBytes(r.freed)}` : '已经很干净了');
      } catch (err) {
        toast('整理失败：' + err.message, 'error');
      } finally {
        b.disabled = false;
        render();
      }
    };
    return h(
      'section.card',
      {},
      h('div.card-title', {}, icon('ri-database-2-line'), '存储空间'),
      usage,
      field(
        '旧图自动压缩',
        segmented([[0, '关'], [7, '7 天后'], [30, '30 天后'], [90, '90 天后']], Number(s.storeCompressAfter) || 0, (v) => saveSettings({ storeCompressAfter: v }), { small: true }),
        '超过这个天数的图压缩成高质量 WebP，一般能省 80% 以上，肉眼几乎看不出差别。提示词等生成信息会保留，存到相册、分享、备份时仍是带信息的 PNG。压缩不能撤销。',
      ),
      field('收藏的图保留原图', toggle(s.storeKeepFavorites !== false, (v) => saveSettings({ storeKeepFavorites: v }))),
      field(
        '回收站自动清空',
        segmented([[0, '关'], [7, '7 天'], [30, '30 天']], Number(s.trashAutoDays) || 0, (v) => saveSettings({ trashAutoDays: v }), { small: true }),
        '移进回收站超过这个天数的图会被彻底删除。',
      ),
      h(
        'div.btn-col',
        {},
        btn('立即整理', (e) => tidy(e, false), { iconName: 'ri-brush-3-line', cls: 'ghost' }),
        btn('压缩全部原图', (e) => tidy(e, true), { iconName: 'ri-file-zip-line', cls: 'ghost' }),
        btn(`清空回收站（${trash} 张）`, async () => {
          if (!trash) return toast('回收站是空的');
          if (!(await confirmDialog(`彻底删除回收站里的 ${trash} 张图？不能恢复。`, { danger: true, ok: '清空' }))) return;
          await store.deleteForever(state.images.filter((i) => i.trashed).map((i) => i.id));
          toast('已清空');
          render();
        }, { iconName: 'ri-delete-bin-2-line', cls: 'ghost' }),
      ),
      h('div.card-title.sub', {}, icon('ri-archive-line'), '备份'),
      h('p.help', {}, '所有图片、草稿、素材和词典修改都只存在这台手机的应用数据里。卸载应用会一起删除，换机前请先导出备份。'),
      h(
        'div.btn-col',
        {},
        btn('导出备份（ZIP）', exportBackup, { iconName: 'ri-archive-line', cls: 'ghost' }),
        btn('从备份恢复', importBackup, { iconName: 'ri-inbox-unarchive-line', cls: 'ghost' }),
      ),
    );
  }

  on('storage', updateUsage);
  on('settings', () => {});
  on('subscription', render);
  on('library', updateUsage);
  render();
  return { el, onShow: render };
}

async function manifest() {
  const { token, relayKey, aiKey, ...settings } = state.settings;
  return {
    app: 'nai-studio-mobile',
    version: 1,
    exportedAt: new Date().toISOString(),
    settings,
    draft: state.draft,
    images: state.images,
    collections: state.collections,
    materials: state.materials,
    dictionary: dict.userEntries(),
  };
}

async function exportBackup() {
  const ok = await confirmDialog(`导出 ${state.images.length} 张图和全部素材、词典修改。文件会保存到「下载/NAI Studio」。令牌和 Key 不会导出。`, { title: '导出备份', ok: '导出' });
  if (!ok) return;
  toast('正在导出…');
  const m = await manifest();
  async function* chunks() {
    const out = [];
    let failed = null;
    const zip = new Zip((err, chunk) => {
      if (err) failed = err;
      else out.push(chunk);
    });
    const add = (name, data) => {
      const f = new ZipPassThrough(name);
      zip.add(f);
      f.push(data, true);
    };
    add('manifest.json', strToU8(JSON.stringify(m)));
    for (const img of state.images) {
      const bytes = await store.pngBytes(img.id);
      if (bytes) add(`images/${img.id}.png`, bytes);
      while (out.length) yield out.shift();
      if (failed) throw failed;
    }
    // reference pictures (底图 / Vibe / 精确参考, Vibe library) that drafts and materials point to
    for (const key of referencedKeys()) {
      const row = await db.get('blobs', key);
      if (row?.png) add(`refs/${key}`, new Uint8Array(await row.png.arrayBuffer()));
      while (out.length) yield out.shift();
      if (failed) throw failed;
    }
    zip.end();
    while (out.length) yield out.shift();
    if (failed) throw failed;
  }
  try {
    const d = new Date();
    const name = `nai-studio-backup-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${d.getHours()}${d.getMinutes()}.zip`;
    const r = await saveLargeFile(name, 'application/zip', chunks());
    toast(r === 'ok' ? `已导出：下载/NAI Studio/${name}` : r === 'permission' ? '请允许存储权限后再试' : r, r === 'ok' ? '' : 'error');
  } catch (e) {
    toast('导出失败：' + e.message, 'error');
  }
}

async function importBackup() {
  const [file] = await pickFiles({ accept: '.zip,application/zip,application/octet-stream', multiple: false });
  if (!file) return;
  toast('正在读取备份…');
  const pngs = new Map();
  const refs = new Map();
  let manifestText = null;
  try {
    await new Promise(async (resolve, reject) => {
      const unzip = new Unzip();
      unzip.register(UnzipInflate);
      unzip.register(UnzipPassThrough);
      let pendingFiles = 0;
      let ended = false;
      const maybeDone = () => {
        if (ended && pendingFiles === 0) resolve();
      };
      unzip.onfile = (f) => {
        if (f.name !== 'manifest.json' && !/^images\/[\w-]+\.png$/.test(f.name) && !/^refs\/ref_[\w-]+$/.test(f.name)) return;
        pendingFiles++;
        const parts = [];
        f.ondata = (err, data, final) => {
          if (err) return reject(err);
          parts.push(data);
          if (final) {
            const blob = new Blob(parts, { type: 'image/png' });
            if (f.name === 'manifest.json') blob.text().then((t) => {
              manifestText = t;
              pendingFiles--;
              maybeDone();
            });
            else if (f.name.startsWith('refs/')) {
              refs.set(f.name.slice(5), blob);
              pendingFiles--;
              maybeDone();
            } else {
              pngs.set(f.name.slice(7, -4), blob);
              pendingFiles--;
              maybeDone();
            }
          }
        };
        f.start();
      };
      const reader = file.stream().getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          unzip.push(value, false);
        }
        unzip.push(new Uint8Array(0), true);
        ended = true;
        maybeDone();
      } catch (e) {
        reject(e);
      }
    });
  } catch (e) {
    return toast('备份文件无法读取：' + e.message, 'error');
  }
  if (!manifestText) return toast('这不是 NAI 工作台的备份文件', 'error');
  const m = JSON.parse(manifestText);
  const existing = new Set(state.images.map((i) => i.id));
  const toAdd = (m.images || []).filter((r) => !existing.has(r.id) && pngs.has(r.id));
  const ok = await confirmDialog(`备份里有 ${m.images?.length || 0} 张图，其中 ${toAdd.length} 张是新的；还有 ${m.materials?.length || 0} 个素材、${m.dictionary?.length || 0} 条词典修改。合并到当前数据？`, { title: '从备份恢复', ok: '合并' });
  if (!ok) return;
  const resumeCleanup = suspendCleanup();
  let n = 0;
  try {
    for (const r of toAdd) {
      const png = pngs.get(r.id);
      const { thumb } = await makeThumb(png);
      // backups hold full PNGs; the storage policy may compress them again later
      delete r.stored;
      delete r.originalSize;
      delete r.compressedAt;
      delete r.noCompress;
      r.size = png.size;
      await db.saveImage(r, png, thumb);
      n++;
      if (n % 20 === 0) toast(`已恢复 ${n} / ${toAdd.length}`);
    }
    for (const [key, blob] of refs) {
      if ((await db.get('blobs', key))?.png) continue;
      const { thumb } = await makeThumb(blob, 320);
      await db.put('blobs', { id: key, png: blob, thumb });
    }
    for (const c of m.collections || []) if (!state.collections.some((x) => x.id === c.id)) await db.put('collections', c);
    for (const mat of m.materials || []) if (!state.materials.some((x) => x.id === mat.id)) await db.put('materials', mat);
    for (const e of m.dictionary || []) await dict.setUser(e.tag, e.cn, e.cat);
  } finally {
    try {
      // Publish even a partial restore before orphan cleanup can run again.
      await store.init();
      emit('library', {});
      emit('collections');
      emit('materials');
    } finally {
      resumeCleanup();
    }
  }
  toast(`恢复完成：新增 ${n} 张图`);
}
