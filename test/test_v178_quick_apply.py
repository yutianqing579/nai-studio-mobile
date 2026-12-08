"""v1.7.8 checks: 快速套用 on the workbench. A header button opens a sheet listing 组合 and 片段; several can be
ticked and applied at once as 切换 (take out what the last quick apply put in, then add), 追加 or 替换.
The mode is remembered, the toast can undo, and the header still fits on narrow phones."""
import json, threading, http.server, socketserver, functools, os, sys, time
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.environ.get('WWW') or os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8816
GUARD = open(os.path.join(HERE, 'dom_guard.js'), encoding='utf8').read()


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


Quiet.extensions_map['.js'] = 'text/javascript'
socketserver.ThreadingTCPServer.allow_reuse_address = True
srv = socketserver.ThreadingTCPServer(('127.0.0.1', PORT), functools.partial(Quiet, directory=WWW))
srv.daemon_threads = True
threading.Thread(target=srv.serve_forever, daemon=True).start()

results = []


def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{detail}]' if detail and not cond else ''))


DRAFT = "import('/js/store.js').then(s => JSON.parse(JSON.stringify(s.state.draft)))"
SETTINGS = "import('/js/store.js').then(s => JSON.parse(JSON.stringify(s.state.settings)))"
BTN = '.workbench .topbar .icon-btn[title="快速套用"]'
LAYER = '.sheet-layer.quick-apply'


def run(page):
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    ids = page.evaluate("""async () => { const s = await import('/js/store.js'); const p = await import('/js/packs.js');
      await s.saveSettings({ token: 'pst-test', confirmCost: false, promptMode: 'text' });
      s.replaceDraft({ ...s.state.draft, model: 'nai-diffusion-4-5-full', prompt: 'masterpiece, outdoors, smile', negative: 'bad hands', characters: [], vibes: [], precise: [], base: null, steps: 28 });
      const a = await s.saveMaterial({ kind: 'pack', name: '红发', prompt: 'red hair, smile', negative: 'blurry', characters: [{ name: 'Alice', prompt: '1girl, alice', negative: '', pos: 'C3' }], params: null });
      const b = await s.saveMaterial({ kind: 'pack', name: '蓝发', prompt: 'blue hair, frown', negative: 'lowres', characters: [{ name: 'Bob', prompt: '1boy, bob', negative: '', pos: 'B2' }], params: { ...p.paramsOf(s.state.draft), steps: 23 } });
      const n = await s.saveMaterial({ kind: 'snippet', name: '夜景', text: 'night, moon' });
      return { a: a.id, b: b.id, n: n.id }; }""")
    page.wait_for_timeout(300)

    def open_sheet():
        page.locator(BTN).click()
        page.wait_for_selector(LAYER + '.open')
        page.wait_for_timeout(250)

    def tick(*keys):
        for k in keys:
            page.locator(f'{LAYER} [data-id="{ids[k]}"]').click()
            page.wait_for_timeout(60)

    def apply():
        page.locator(f'{LAYER} .sheet-actions .btn.primary').click()
        page.wait_for_timeout(450)

    def mode(label):
        page.locator(f'{LAYER} .seg button', has_text=label).click()
        page.wait_for_timeout(100)

    def chars():
        return [c['name'] for c in page.evaluate(DRAFT)['characters']]

    # ---- the button and the sheet ----
    check('the workbench has a 快速套用 button', page.locator(BTN).count() == 1)
    open_sheet()
    text = page.locator(LAYER).inner_text()
    check('the sheet lists 组合 and 片段 under their own headings', page.locator(f'{LAYER} .qa-group-title').count() == 2 and '组合' in text and '片段' in text, text[:120])
    check('… with every pack and snippet as a row', all(page.locator(f'{LAYER} [data-id="{ids[k]}"]').count() == 1 for k in 'abn'))
    check('切换 is the default mode', page.locator(f'{LAYER} .seg button.active').inner_text() == '切换')
    apply()
    check('nothing ticked: it says so and stays open', page.locator(LAYER + '.open').count() == 1 and '至少选一项' in page.locator('#toast').inner_text())

    # ---- switch with no earlier quick apply = add ----
    tick('a')
    apply()
    d = page.evaluate(DRAFT)
    check('first 切换 adds the pack (no duplicate smile)', d['prompt'] == 'masterpiece, outdoors, smile, red hair' and d['negative'] == 'bad hands, blurry' and chars() == ['Alice'], d['prompt'] + ' | ' + d['negative'])
    toast = page.locator('#toast').inner_text()
    check('… the sheet closes and the toast names it with undo', page.locator(LAYER).count() == 0 and '已切换到「红发」' in toast and '撤销' in toast, toast)

    # ---- the user adds something of their own, then switches to 蓝发 + 夜景 ----
    page.evaluate("import('/js/store.js').then(s => s.setDraft({ prompt: s.state.draft.prompt + ', solo' }))")
    page.wait_for_timeout(200)
    open_sheet()
    row_a = page.locator(f'{LAYER} [data-id="{ids["a"]}"]')
    check('what is in use is marked 在用', 'current' in (row_a.get_attribute('class') or '') and '在用' in row_a.inner_text())
    tick('b', 'n')
    apply()
    d = page.evaluate(DRAFT)
    check('切换 takes out the last set and puts in the new ones in tick order', d['prompt'] == 'masterpiece, outdoors, smile, solo, blue hair, frown, night, moon', d['prompt'])
    check('… keeps the user\'s own tags, including one the pack also had (smile)', 'solo' in d['prompt'] and 'smile' in d['prompt'])
    check('… swaps the negative and the characters', d['negative'] == 'bad hands, lowres' and chars() == ['Bob'], f"{d['negative']} {chars()}")
    check('… and applies the pack\'s parameters', d['steps'] == 23, str(d['steps']))
    check('the toast lists both names', '已切换到「蓝发、夜景」' in page.locator('#toast').inner_text(), page.locator('#toast').inner_text())

    # ---- undo ----
    page.locator('#toast .toast-act').click()
    page.wait_for_timeout(300)
    d = page.evaluate(DRAFT)
    check('撤销 brings back the draft from before', d['prompt'] == 'masterpiece, outdoors, smile, red hair, solo' and chars() == ['Alice'] and d['steps'] == 28, d['prompt'])
    rec = page.evaluate(SETTINGS).get('quickApplied') or {}
    check('… and the record of what is in use', rec.get('ids') == [ids['a']], str(rec.get('ids')))
    open_sheet()
    tick('b')
    apply()
    d = page.evaluate(DRAFT)
    check('so switching again after undo still takes out 红发', d['prompt'] == 'masterpiece, outdoors, smile, solo, blue hair, frown' and chars() == ['Bob'], d['prompt'])

    # ---- append, remembered ----
    open_sheet()
    mode('追加')
    tick('n')
    apply()
    d = page.evaluate(DRAFT)
    check('追加 adds to what is there', d['prompt'] == 'masterpiece, outdoors, smile, solo, blue hair, frown, night, moon' and chars() == ['Bob'], d['prompt'])
    check('the mode is remembered', page.evaluate(SETTINGS).get('quickApplyMode') == 'append')
    open_sheet()
    check('… and preselected next time', page.locator(f'{LAYER} .seg button.active').inner_text() == '追加')

    # ---- replace ----
    mode('替换')
    tick('a')
    apply()
    d = page.evaluate(DRAFT)
    check('替换 swaps whole parts', d['prompt'] == 'red hair, smile' and d['negative'] == 'blurry' and chars() == ['Alice'], f"{d['prompt']} | {d['negative']} | {chars()}")
    check('… leaving parts the pack does not have (steps stay 23)', d['steps'] == 23)
    open_sheet()
    mode('切换')
    tick('n')
    apply()
    d = page.evaluate(DRAFT)
    check('切换 after 替换 takes the replaced set out again', d['prompt'] == 'night, moon' and d['negative'] == '' and chars() == [], f"{d['prompt']} | {d['negative']} | {chars()}")

    # ---- uses ----
    uses = page.evaluate("""(ids) => import('/js/store.js').then(s => Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, s.state.materials.find(m => m.id === id).uses || 0])))""", ids)
    check('each use is counted on the material', uses == {'a': 2, 'b': 2, 'n': 3}, str(uses))

    # ---- edge cases found in review ----
    more = page.evaluate("""async () => { const s = await import('/js/store.js');
      const mk = async (m) => (await s.saveMaterial(m)).id;
      return {
        smile: await mk({ kind: 'snippet', name: '笑', text: 'smile' }),
        frown: await mk({ kind: 'snippet', name: '皱眉', text: 'frown' }),
        color: await mk({ kind: 'snippet', name: '小写池', text: '__color__' }),
        v45: await mk({ kind: 'pack', name: '换V4.5', prompt: 'sky', negative: '', characters: [], params: { model: 'nai-diffusion-4-5-full' } }),
        twins: await mk({ kind: 'pack', name: '双人', prompt: '', negative: '', characters: [{ name: 'T1', prompt: 'a', negative: '', pos: 'C3' }, { name: 'T2', prompt: 'b', negative: '', pos: 'C3' }], params: null }),
      }; }""")
    ids.update(more)

    def qa(keys, how):
        page.evaluate("""async ([ids, how]) => { const p = await import('/js/packs.js'); p.quickApply(ids, how); }""", [[ids[k] for k in keys], how])
        page.wait_for_timeout(150)
        return page.evaluate(DRAFT)

    def set_prompt(text, **extra):
        # a fresh draft, as when one is loaded from history or read from an image (no quick-apply mark)
        page.evaluate("""async ([t, extra]) => { const s = await import('/js/store.js');
          const d = { ...s.state.draft, prompt: t, characters: [], ...extra }; delete d.quickApplyId; s.replaceDraft(d); }""", [text, extra])
        page.wait_for_timeout(150)

    set_prompt('masterpiece, (smile)')
    qa(['smile'], 'switch')
    d = qa(['frown'], 'switch')
    check('a weighted (smile) the user had is not taken out for a plain smile', d['prompt'] == 'masterpiece, (smile), frown', d['prompt'])

    set_prompt('masterpiece, Text: HELLO')
    d = qa(['smile'], 'switch')
    check('new tags go in front of a Text: block, not into it', d['prompt'] == 'masterpiece, smile, Text: HELLO', d['prompt'])
    d = qa(['frown'], 'switch')
    check('… and switching swaps them there', d['prompt'] == 'masterpiece, frown, Text: HELLO', d['prompt'])

    set_prompt('masterpiece, __Color__')
    d = qa(['color'], 'append')
    check('random pools whose names differ only in case are both kept', d['prompt'] == 'masterpiece, __Color__, __color__', d['prompt'])

    set_prompt('masterpiece')
    qa(['smile'], 'switch')
    set_prompt('loaded from history, smile')  # another draft replaces this one (like 回到这张的提示词 / 读图)
    d = qa(['frown'], 'switch')
    check('after another draft is loaded, the old record is ignored (its smile stays)', d['prompt'] == 'loaded from history, smile, frown', d['prompt'])
    open_sheet()
    check('… and nothing old is marked 在用', page.locator(f'{LAYER} [data-id="{ids["smile"]}"]').inner_text().find('在用') < 0)
    page.locator(f'{LAYER} .sheet-actions .btn.ghost').click()
    page.wait_for_timeout(300)

    # whole-prompt replacement through the normal pack dialog or the AI assistant also retires the record
    for how, js in (('pack 替换', """async () => { const p = await import('/js/packs.js'); const s = await import('/js/store.js');
                        p.applyPack({ ...s.state.materials.find(m => m.name === '红发') }, { prompt: true }, 'replace'); }"""),
                    ('assistant 替换', """async () => { const a = await import('/js/assist.js');
                        a.applyResult({ groups: [{ key: 'base', items: [{ text: 'scene', selected: true }, { text: 'smile', selected: true }] }] }, 'replace'); }""")):
        set_prompt('masterpiece')
        qa(['smile'], 'switch')
        page.evaluate(js)
        page.wait_for_timeout(200)
        before = page.evaluate(DRAFT)['prompt']
        d = qa(['frown'], 'switch')
        check(f'after a {how}, switching keeps the new prompt\'s own smile', 'smile' in before and 'smile' in d['prompt'] and d['prompt'].endswith('frown'), f'{before} -> {d["prompt"]}')

    set_prompt('base')
    qa(['twins'], 'append')
    qa(['twins'], 'append')
    cids = [c['id'] for c in page.evaluate(DRAFT)['characters']]
    check('added characters always get distinct ids', len(cids) == 4 and len(set(cids)) == 4, str(cids))

    # undo after a later edit does not throw the edit away
    set_prompt('base')
    open_sheet()
    tick('smile')
    apply()
    page.evaluate("import('/js/store.js').then(s => s.setDraft({ prompt: s.state.draft.prompt + ', my edit' }))")
    page.wait_for_timeout(200)
    page.locator('#toast .toast-act').click()
    page.wait_for_timeout(300)
    d = page.evaluate(DRAFT)
    check('撤销 after a later edit keeps the edit and says why', d['prompt'] == 'base, smile, my edit' and '不能撤销' in page.locator('#toast').inner_text(), d['prompt'] + ' | ' + page.locator('#toast').inner_text())

    # a pack whose parameters change the model asks first when something would be lost
    eight = [{'id': f'x{i}', 'name': f'P{i}', 'prompt': f'p{i}', 'negative': '', 'pos': 'C3', 'enabled': True} for i in range(8)]
    page.evaluate("""async (chars) => { const s = await import('/js/store.js');
      s.replaceDraft({ ...s.state.draft, model: 'nai-diffusion-5-full', prompt: 'v5 base', characters: chars }); }""", eight)
    page.wait_for_timeout(200)
    open_sheet()
    tick('v45')
    apply()
    confirm = page.locator('.sheet-layer.open').last
    check('switching model through a pack asks before dropping characters', '不支持' in confirm.inner_text() and '超出 6 个的角色' in confirm.inner_text(), confirm.inner_text()[:80])
    confirm.locator('.sheet-actions .btn.ghost').click()
    page.wait_for_timeout(350)
    d = page.evaluate(DRAFT)
    check('… cancelling changes nothing and keeps the panel open', d['model'] == 'nai-diffusion-5-full' and len(d['characters']) == 8 and page.locator(LAYER + '.open').count() == 1)
    apply()
    page.locator('.sheet-layer.open').last.locator('.sheet-actions .btn.primary').click()
    page.wait_for_timeout(500)
    d = page.evaluate(DRAFT)
    check('… confirming switches the model and keeps 6 characters', d['model'] == 'nai-diffusion-4-5-full' and len(d['characters']) == 6 and 'sky' in d['prompt'], f"{d['model']} {len(d['characters'])}")

    # only one kind saved: no empty heading for the other
    page.evaluate("""async (ids) => { const s = await import('/js/store.js');
      for (const m of [...s.state.materials]) if (m.kind === 'snippet') await s.deleteMaterial(m.id); }""", ids)
    page.wait_for_timeout(200)
    open_sheet()
    titles = page.locator(f'{LAYER} .qa-group-title').all_inner_texts()
    check('with only packs saved there is no empty 片段 heading', titles == ['组合'], str(titles))
    page.locator(f'{LAYER} .sheet-actions .btn.ghost').click()
    page.wait_for_timeout(300)
    ids = {k: v for k, v in ids.items() if k in ('a', 'b', 'v45', 'twins')}

    # ---- header fits ----
    for w in (320, 360, 390, 412):
        page.set_viewport_size({'width': w, 'height': 800})
        page.wait_for_timeout(250)
        m = page.evaluate("""() => { const t = document.querySelector('.workbench .topbar'); const r = t.getBoundingClientRect();
          const items = [...t.children].map(e => e.getBoundingClientRect()).filter(b => b.width);
          return { over: t.scrollWidth - t.clientWidth, page: document.documentElement.scrollWidth - innerWidth,
                   out: items.filter(b => b.left < r.left - 0.5 || b.right > r.right + 0.5).length,
                   btn: (() => { const b = t.querySelector('.icon-btn[title="快速套用"]').getBoundingClientRect(); return b.width >= 36 && b.right <= innerWidth; })() }; }""")
        check(f'{w}px: the top bar fits with the new button whole', m['over'] <= 0 and m['page'] <= 0 and m['out'] == 0 and m['btn'], str(m))
        page.screenshot(path=f'{OUT}/178-header-{w}.png', clip={'x': 0, 'y': 0, 'width': w, 'height': 70})
    page.set_viewport_size({'width': 390, 'height': 844})
    page.wait_for_timeout(200)
    open_sheet()
    page.screenshot(path=f'{OUT}/178-sheet.png')
    page.locator(f'{LAYER} .sheet-actions .btn.ghost').click()
    page.wait_for_timeout(300)

    # ---- empty ----
    page.evaluate("""async (ids) => { const s = await import('/js/store.js'); for (const id of Object.values(ids)) await s.deleteMaterial(id); }""", ids)
    page.wait_for_timeout(200)
    open_sheet()
    check('with nothing saved it says so', '还没有组合或片段' in page.locator(LAYER).inner_text())
    page.locator(f'{LAYER} .btn', has_text='去素材库').click()
    page.wait_for_timeout(400)
    check('… and 去素材库 opens the materials tab', page.locator('.view.materials.active, .materials.active').count() == 1 and page.locator(LAYER).count() == 0)

    problems = page.evaluate('window.__domProblems')
    check('nothing stray turned into text', not problems, '; '.join(problems[:5]))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
    ctx.add_init_script(GUARD)
    page = ctx.new_page()
    page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type == 'error' and 'Failed to load resource' not in m.text else None)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.route('https://image.novelai.net/**', lambda r: r.fulfill(status=500, body=''))
    page.route('https://api.novelai.net/**', lambda r: r.fulfill(status=500, body=''))
    try:
        run(page)
    except Exception as ex:
        print('CRASH', ex.__class__.__name__, str(ex)[:900])
        page.screenshot(path=f'{OUT}/fail.png')
        results.append(('crash', False))
    browser.close()
srv.shutdown()
print('ERRORS', errors)
failed = [n for n, ok in results if not ok]
print(f'{len(results) - len(failed)}/{len(results)} passed', 'FAILED: ' + ', '.join(failed) if failed else '')
sys.exit(1 if failed or errors else 0)
