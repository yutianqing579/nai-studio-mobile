"""v1.7.0 checks: Danbooru lookups (mocked Danbooru): unknown tags looked up in one batch, kinds, counts,
missing / deprecated marks, cache kept across restarts, other names as translations, online search from the
autocomplete and the dictionary (Chinese names too), the on/off setting and network failures."""
import json, threading, http.server, socketserver, functools, os, sys, time
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.environ.get('WWW') or os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8805
GUARD = open(os.path.join(HERE, 'dom_guard.js'), encoding='utf8').read()
CORS = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'content-type': 'application/json'}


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


TAGS = {
    'zz_char_test': {'category': 4, 'post_count': 15234, 'is_deprecated': False},
    'zz_artist_test': {'category': 1, 'post_count': 812, 'is_deprecated': False},
    'zz_series_test': {'category': 3, 'post_count': 230000, 'is_deprecated': False},
    'zz_old_test': {'category': 0, 'post_count': 40, 'is_deprecated': True},
}
calls = []
mode = {'down': False}


def danbooru(route, request):
    if request.method == 'OPTIONS':
        return route.fulfill(status=204, headers=CORS)
    if mode['down']:
        return route.abort('connectionrefused')
    u = urlparse(request.url)
    q = parse_qs(u.query)
    calls.append((u.path, q))
    if u.path == '/tags.json':
        names = q.get('search[name][]', [])
        body = [{'name': n, **TAGS[n]} for n in names if n in TAGS]
    elif u.path == '/autocomplete.json':
        s = q['search[query]'][0]
        body = []
        if s.startswith('初音') or 'miku' in s:
            body = [{'type': 'tag-other-name' if not s.isascii() else 'tag-word', 'label': 'hatsune miku', 'value': 'hatsune_miku', 'category': 4, 'post_count': 150000, 'antecedent': '初音未来' if not s.isascii() else None},
                    {'type': 'tag', 'label': 'zz miku variant test', 'value': 'zz_miku_variant_test', 'category': 4, 'post_count': 3100}]
    elif u.path == '/wiki_pages.json':
        t = q['search[title]'][0]
        body = [{'title': t, 'other_names': ['初音ミク', '初音未来', '하츠네 미쿠']}] if t == 'zz_char_test' else []
    else:
        body = []
    return route.fulfill(status=200, headers=CORS, body=json.dumps(body))


DRAFT = "import('/js/store.js').then(s => JSON.parse(JSON.stringify(s.state.draft)))"


def center(box):
    return box['x'] + box['width'] / 2, box['y'] + box['height'] / 2


def run(page):
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.evaluate("""async () => { const s = await import('/js/store.js'); await (await import('/js/dict.js')).load();
      await s.saveSettings({ promptMode: 'chips', showTranslation: true }); }""")
    PROMPT = '1girl, zz_char_test, zz_artist_test, zz_series_test, zz_old_test, zz_typo_test, masterpiece, very aesthetic'
    page.evaluate("""async (p) => { const s = await import('/js/store.js'); s.replaceDraft({ ...s.state.draft, model: 'nai-diffusion-4-5-full', characters: [], prompt: p }); }""", PROMPT)
    page.wait_for_timeout(500)
    base = lambda: page.locator('.workbench .prompt-editor').first
    chip = lambda name: base().locator('.chip', has=page.locator('.chip-main', has_text=name)).first
    unknown = page.evaluate("""async () => { const d = await import('/js/dict.js'); return ['zz_char_test', 'masterpiece', 'very aesthetic', '1girl'].map(t => !!d.lookup(t)); }""")
    check('the test tags are not in the dictionary', unknown[0] is False and unknown[3] is True, str(unknown))
    note = base().locator('.pe-notes .db-note')
    check('the box offers to look up the tags the dictionary lacks', note.count() == 1 and '5 个 Tag 词典里没有' in note.inner_text(), note.inner_text() if note.count() else 'none')
    check('nothing is sent before asking', not calls)
    note.locator('.pe-note-act', has_text='查 Danbooru').click()
    for _ in range(50):
        if base().locator('.chip.db-missing').count():
            break
        page.wait_for_timeout(100)
    tag_calls = [c for c in calls if c[0] == '/tags.json']
    check('they go out in one request', len(tag_calls) == 1 and sorted(tag_calls[0][1]['search[name][]']) == sorted(['zz_char_test', 'zz_artist_test', 'zz_series_test', 'zz_old_test', 'zz_typo_test']), str(tag_calls))
    check('NovelAI\'s own quality words are not asked about', 'masterpiece' not in str(tag_calls))
    check('the kind and count show under the tag', '角色 · 1.5 万 张' in chip('zz_char_test').inner_text(), chip('zz_char_test').inner_text())
    cls = lambda n: chip(n).get_attribute('class')
    check('characters, works and artists get their colours', 'cat-3' in cls('zz_char_test') and 'cat-3' in cls('zz_series_test') and 'cat-1' in cls('zz_artist_test'), f"{cls('zz_char_test')} | {cls('zz_artist_test')}")
    check('a tag Danbooru does not have is marked', 'db-missing' in cls('zz_typo_test') and 'Danbooru 上没有：zz_typo_test' in base().locator('.pe-notes').inner_text())
    check('a deprecated tag is marked', 'db-deprecated' in cls('zz_old_test') and '已弃用：zz_old_test' in base().locator('.pe-notes').inner_text())
    check('the offer to look up is gone', base().locator('.db-note').count() == 0)
    page.screenshot(path=f'{OUT}/170-01-lookup.png')

    # remembered across a restart
    page.wait_for_timeout(600)
    n = len(calls)
    page.reload()
    page.wait_for_selector('.bottom-nav')
    page.wait_for_timeout(700)
    check('looked-up tags are remembered after a restart', 'db-missing' in cls('zz_typo_test') and '角色' in chip('zz_char_test').inner_text() and len(calls) == n)

    # the tag editor: kind, other names as a translation
    x, y = center(chip('zz_char_test').bounding_box())
    page.mouse.click(x, y)
    page.wait_for_timeout(300)
    sh = page.locator('.sheet-layer')
    check('the tag editor says what Danbooru knows', 'Danbooru · 角色 · 1.5 万 张' in sh.inner_text(), sh.inner_text()[:200])
    sh.locator('.btn', has_text='看别名').click()
    page.wait_for_timeout(500)
    check('its other names are listed', sh.locator('.db-name-list .mini').count() == 3)
    sh.locator('.db-name-list .mini', has_text='初音未来').click()
    page.wait_for_timeout(400)
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(300)
    check('picking one makes it the translation', '初音未来' in chip('zz_char_test').inner_text(), chip('zz_char_test').inner_text())
    check('… kept in the user dictionary as a character', page.evaluate("import('/js/dict.js').then(d => d.lookup('zz_char_test'))") == {'tag': 'zz_char_test', 'cn': '初音未来', 'cat': 3, 'user': True})
    x, y = center(chip('zz_typo_test').bounding_box())
    page.mouse.click(x, y)
    page.wait_for_timeout(300)
    check('a missing tag explains itself', '可能拼错了' in page.locator('.sheet-layer').inner_text())
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(300)

    # online search from the add box, with a Chinese name
    inp = base().locator('.chip-input')
    inp.fill('初音')
    page.wait_for_timeout(400)
    row = base().locator('.ac-item', has_text='在 Danbooru 搜「初音」')
    check('the suggestions offer a Danbooru search', row.count() == 1)
    row.click()
    page.wait_for_timeout(700)
    items = base().locator('.ac-item')
    check('Chinese names find the tag', items.count() == 2 and 'hatsune miku' in items.first.inner_text() and '初音未来' in items.first.inner_text() and '角色' in items.first.inner_text(), items.first.inner_text() if items.count() else 'none')
    auto = [c for c in calls if c[0] == '/autocomplete.json'][-1][1]
    check('… using Danbooru\'s own search', auto['search[query]'] == ['初音'] and auto['search[type]'] == ['tag_query'])
    items.first.click()
    page.wait_for_timeout(400)
    check('picking a result adds the tag', page.evaluate(DRAFT)['prompt'].endswith(', hatsune miku'), page.evaluate(DRAFT)['prompt'])
    inp.fill('miku')
    page.wait_for_timeout(300)
    base().locator('.ac-item', has_text='在 Danbooru 搜「miku」').click()
    page.wait_for_timeout(600)
    auto = [c for c in calls if c[0] == '/autocomplete.json'][-1][1]
    check('English searches go out in Danbooru spelling', auto['search[query]'] == ['miku'])
    inp.fill('')

    # the dictionary page
    page.click('.nav-item[data-tab=dictionary]')
    page.wait_for_timeout(300)
    page.locator('.dictionary input.search').fill('初音')
    page.wait_for_timeout(500)
    btn = page.locator('.dictionary .db-search-btn')
    check('the dictionary offers a Danbooru search', btn.count() == 1)
    btn.click()
    page.wait_for_timeout(700)
    check('… and lists what it finds with kind and count', page.locator('.dictionary .db-row').count() == 2 and '角色 · 15 万' in page.locator('.dictionary .db-row').first.inner_text(), page.locator('.dictionary .db-search').inner_text()[:200])
    page.locator('.dictionary .db-row').nth(1).click()
    page.wait_for_timeout(300)
    page.locator('.sheet-layer button', has_text='存进我的词典').first.click()
    page.wait_for_timeout(300)
    page.locator('.dialog input, .sheet-layer input.input').last.fill('初音未来（Append）')
    page.locator('.sheet-actions .btn.primary').last.click()
    page.wait_for_timeout(400)
    saved = page.evaluate("import('/js/dict.js').then(d => d.lookup('zz_miku_variant_test'))")
    check('a result can be saved into the user dictionary', saved and saved['cn'] == '初音未来（Append）' and saved['cat'] == 3, str(saved))
    check('… and the Danbooru results stay on screen', page.locator('.dictionary .db-row').count() == 2)
    page.screenshot(path=f'{OUT}/170-02-dict.png')

    # network trouble
    mode['down'] = True
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(300)
    page.evaluate("""async () => { const s = await import('/js/store.js'); s.replaceDraft({ ...s.state.draft, prompt: '1girl, zz_new_one_test' }); }""")
    page.wait_for_timeout(400)
    base().locator('.db-note .pe-note-act').click()
    page.wait_for_timeout(1200)
    check('when Danbooru cannot be reached it says so', '连不上 Danbooru' in page.locator('#toast').inner_text(), page.locator('#toast').inner_text())
    check('… and the offer stays', base().locator('.db-note').count() == 1)
    mode['down'] = False

    # off switch
    page.evaluate("import('/js/store.js').then(s => s.saveSettings({ danbooru: false }))")
    page.wait_for_timeout(400)
    base().locator('.chip-input').fill('初音')
    page.wait_for_timeout(300)
    check('switched off: no offers anywhere', base().locator('.db-note').count() == 0 and base().locator('.ac-item', has_text='Danbooru').count() == 0)
    base().locator('.chip-input').fill('')
    page.evaluate("import('/js/store.js').then(s => s.saveSettings({ danbooru: true }))")

    problems = page.evaluate('window.__domProblems')
    check('no array or object turned into text', not problems, '; '.join(problems[:5]))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
    ctx.add_init_script(GUARD)
    page = ctx.new_page()
    page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type == 'error' and 'Failed to load resource' not in m.text and 'ERR_CONNECTION_REFUSED' not in m.text else None)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.route('https://danbooru.donmai.us/**', danbooru)
    page.route('https://api.novelai.net/**', lambda r: r.fulfill(status=200, headers=CORS, body=json.dumps({'tier': 3, 'active': True, 'trainingStepsLeft': {'fixedTrainingStepsLeft': 5000, 'purchasedTrainingSteps': 0}})))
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
