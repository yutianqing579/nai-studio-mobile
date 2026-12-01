// Dictionary: search 52k tags with Chinese translations, add them to the prompt, edit translations.
import { h, icon, iconBtn, sheet, toast, choose, promptDialog, confirmDialog } from './ui.js';
import * as dict from './dict.js';
import { state, setDraft, emit } from './store.js';
import { copyText } from './native.js';
import * as danbooru from './danbooru.js';

export function dictView() {
  const el = h('div.view.dictionary');
  const search = h('input.input.search', { type: 'search', placeholder: '英文 Tag 或中文，例如 长发 / smile', enterkeyhint: 'search' });
  let cat = -1;
  let mine = false;
  const chips = h('div.filter-row');
  const list = h('div.dict-list');
  const status = h('div.lib-status');
  el.append(
    h('header.topbar', {}, h('div.search-wrap', {}, icon('ri-search-line'), search), iconBtn('ri-add-line', addEntry, { title: '添加词条' })),
    chips,
    h('div.scroll', {}, status, list, h('div.bottom-space')),
  );

  function renderChips() {
    chips.replaceChildren(
      h('button.filter-chip' + (cat === -1 && !mine ? '.active' : ''), { type: 'button', onclick: () => ((cat = -1), (mine = false), renderChips(), render()) }, '全部'),
      h('button.filter-chip' + (mine ? '.active' : ''), { type: 'button', onclick: () => ((mine = true), (cat = -1), renderChips(), render()) }, icon('ri-user-line'), '我的'),
      ...dict.CATEGORIES.slice(1).map(([, cn], i) =>
        h('button.filter-chip' + (cat === i + 1 ? '.active' : ''), { type: 'button', onclick: () => ((cat = i + 1), (mine = false), renderChips(), render()) }, cn),
      ),
    );
  }

  function render() {
    if (!dict.isReady()) {
      status.textContent = '词典加载中…';
      dict.load().then(render);
      return;
    }
    const q = search.value.trim();
    let results;
    if (mine) {
      results = dict.userEntries().filter((e) => !q || e.tag.includes(q) || e.cn.includes(q)).map((e) => ({ ...e, user: true }));
    } else results = dict.search(q, { limit: 150, cat });
    status.textContent = mine ? `我的词条 ${results.length} 条` : q ? `显示前 ${results.length} 条` : `共 ${dict.count().toLocaleString()} 条，输入关键词搜索`;
    const online =
      q && !mine && danbooru.enabled()
        ? h('div.db-search', {}, h('button.btn.ghost.small.db-search-btn', { type: 'button', onclick: () => searchOnline(q, online) }, icon('ri-global-line'), ` 在 Danbooru 搜「${q}」`), h('div.help', {}, '找角色、作品、画师时好用；中文、日文名也能搜。'))
        : null;
    if (online && lastOnline.q === q) showOnline(q, lastOnline.found, online);
    list.replaceChildren(
      ...(online && !results.length ? [online] : []),
      ...results.map((r) =>
        h(
          'button.dict-row',
          { type: 'button', onclick: () => entryMenu(r) },
          h('div.dict-main', {}, h('span.dict-tag', {}, r.tag.replace(/_/g, ' ')), r.user ? h('span.badge', {}, '我的') : null),
          h('div.dict-cn', {}, r.cn || '—'),
          h('span.dict-cat', {}, r.phrase ? '常用说法' : dict.CATEGORIES[r.cat]?.[1] || ''),
        ),
      ),
      ...(online && results.length ? [online] : []),
    );
  }

  let lastOnline = { q: null, found: [] };
  async function searchOnline(q, box) {
    const btnEl = box.querySelector('.db-search-btn');
    btnEl.disabled = true;
    btnEl.lastChild.textContent = ' 正在查 Danbooru…';
    try {
      const found = await danbooru.search(q, 20);
      lastOnline = { q, found };
      showOnline(q, found, box);
    } catch (e) {
      btnEl.disabled = false;
      btnEl.lastChild.textContent = ` 在 Danbooru 搜「${q}」`;
      toast(e.message, 'error');
    }
  }

  function showOnline(q, found, box) {
    {
      box.replaceChildren(
        h('div.db-title', {}, icon('ri-global-line'), ` Danbooru：「${q}」找到 ${found.length} 个`),
        ...(found.length
          ? found.map((f) =>
              h(
                'button.dict-row.db-row',
                { type: 'button', onclick: () => entryMenu({ tag: f.tag, cn: dict.translate(f.tag) || (/[\u4e00-\u9fff]/.test(f.matched) ? f.matched : /[\u4e00-\u9fff]/.test(q) ? q : ''), cat: danbooru.TO_DICT_CAT[f.category] ?? 0, online: true, user: false }) },
                h('div.dict-main', {}, h('span.dict-tag', {}, f.tag)),
                h('div.dict-cn', {}, [dict.translate(f.tag), f.matched].filter(Boolean).join(' · ') || '—'),
                h('span.dict-cat', {}, `${danbooru.DB_CATEGORY[f.category] || '普通'} · ${danbooru.countText(f.count)}`),
              ),
            )
          : [h('div.help', {}, 'Danbooru 上没找到。英文试试换个写法，或者用日文名。')]),
      );
    }
  }

  async function entryMenu(r) {
    const tag = r.tag.replace(/_/g, ' ');
    const options = [
      { value: 'prompt', label: '加入提示词', icon: 'ri-add-circle-line' },
      { value: 'negative', label: '加入负面提示词', icon: 'ri-forbid-line' },
      ...state.draft.characters.map((c, i) => ({ value: 'char:' + i, label: `加入${c.name || '角色 ' + (i + 1)}`, icon: 'ri-user-line' })),
      { value: 'copy', label: '复制', icon: 'ri-file-copy-line' },
    ];
    if (r.online && !dict.lookup(r.tag)) options.push({ value: 'save', label: '存进我的词典', icon: 'ri-bookmark-line', hint: r.cn ? `译文：${r.cn}` : '会请你填一个中文译文' });
    else if (!r.phrase) options.push({ value: 'edit', label: '修改译文', icon: 'ri-translate-2' });
    if (r.user) options.push({ value: 'remove', label: '删除我的译文', icon: 'ri-delete-bin-line' });
    const v = await choose(`${tag}　${r.cn}`, options);
    const append = (text) => [String(text || '').trim().replace(/[,，]\s*$/, ''), tag].filter(Boolean).join(', ');
    if (v === 'prompt') {
      setDraft({ prompt: append(state.draft.prompt) });
      toast('已加入提示词');
    } else if (v === 'negative') {
      setDraft({ negative: append(state.draft.negative) });
      toast('已加入负面提示词');
    } else if (v?.startsWith('char:')) {
      const c = state.draft.characters[Number(v.slice(5))];
      c.prompt = append(c.prompt);
      setDraft({});
      toast(`已加入${c.name}`);
    } else if (v === 'copy') {
      await copyText(tag);
      toast('已复制');
    } else if (v === 'save') {
      const cn = await promptDialog(`「${tag}」的译文`, r.cn || '');
      if (cn === null) return;
      await dict.setUser(r.tag.replace(/ /g, '_'), cn.trim(), r.cat ?? 0);
      toast('已存进我的词典');
      render();
    } else if (v === 'edit') {
      const cn = await promptDialog(`「${tag}」的译文`, r.cn);
      if (cn === null) return;
      await dict.setUser(r.tag, cn, r.cat);
      render();
    } else if (v === 'remove') {
      if (await confirmDialog('删除这条你自己的译文？内置译文会恢复显示。')) {
        await dict.removeUser(r.tag);
        render();
      }
    }
  }

  async function addEntry() {
    const tag = await promptDialog('英文 Tag', search.value && !/[㐀-鿿]/.test(search.value) ? search.value : '');
    if (!tag?.trim()) return;
    const cn = await promptDialog('中文译文', '');
    if (cn === null) return;
    const c = await choose('分类', dict.CATEGORIES.map(([, name], i) => ({ value: i, label: name })), 0);
    await dict.setUser(tag, cn, c ?? 0);
    toast('已添加');
    mine = true;
    renderChips();
    render();
  }

  let t;
  search.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(render, 150);
  });
  renderChips();
  return { el, onShow: render };
}
