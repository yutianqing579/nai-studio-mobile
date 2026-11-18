"""v1.2 checks: offline Chinese → tags, AI assistant (mocked OpenAI-compatible API), Chinese warning."""
import json, threading, http.server, socketserver, functools, io, base64, os, sys, time, zipfile
from PIL import Image
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8793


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

CORS = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS'}
llm = []   # chat requests seen by the mock model
nai = []   # image requests seen by the mock NovelAI
KEY = 'sk-test-123456'


def reply(route, content, status=200):
    body = {'choices': [{'message': {'role': 'assistant', 'content': content}}]} if status == 200 else content
    route.fulfill(status=status, headers={**CORS, 'content-type': 'application/json'}, body=json.dumps(body))


def handle_llm(route, request):
    if request.method == 'OPTIONS':
        return route.fulfill(status=204, headers=CORS)
    if request.headers.get('authorization') != f'Bearer {KEY}':
        return reply(route, {'error': {'message': f'Incorrect API key provided: {request.headers.get("authorization", "")[7:]}'}}, 401)
    if request.url.endswith('/models'):
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/json'}, body=json.dumps({'data': [{'id': 'mock-small'}, {'id': 'mock-large'}]}))
    body = json.loads(request.post_data)
    llm.append({'url': request.url, 'body': body})
    msgs = body['messages']
    system = msgs[0]['content'] if msgs[0]['role'] == 'system' else ''
    user = msgs[-1]['content']
    if not system:
        return reply(route, 'OK')
    if system.startswith('Some tags'):
        table = json.loads(user.split('\n\n', 1)[1])
        fixes = []
        for row in table:
            cands = [c.split('（')[0] for c in row['candidates']]
            if row['tag'] == 'black long straight hair':
                fixes.append({'tag': row['tag'], 'action': 'use', 'use': [c for c in ('black hair', 'long hair', 'straight hair') if c in cands] + ['totally invented']})
            elif row['tag'] == 'sitting by the window':
                fixes.append({'tag': row['tag'], 'action': 'use', 'use': [c for c in ('sitting', 'window') if c in cands]})
            elif row['tag'] == 'mio (my original)':
                fixes.append({'tag': row['tag'], 'action': 'keep'})
            elif row['tag'] == 'pointless filler':
                fixes.append({'tag': row['tag'], 'action': 'drop'})
        return reply(route, '```json\n' + json.dumps({'fixes': fixes}) + '\n```')
    if '坏掉' in user:
        return reply(route, '抱歉，我不太明白你的意思。')
    v5 = 'sentence": one short' in system
    data = {
        'base': ['2girls', 'Classroom', 'sunset', 'masterpiece', 'holding_hands', 'night sky', 'pointless filler', '{{window}}'],
        'characters': [
            {'name': '黑发女孩', 'tags': ['black long straight hair', 'serafuku', 'smile', 'mio (my original)']},
            {'name': '红发女孩', 'tags': ['red hair', 'ponytail', 'glasses', 'blush', 'sitting by the window', 'quantum blorp']},
        ],
        'negative': ['hat'],
        'sentence': 'the red-haired girl sits to the left of the black-haired girl' if v5 else '',
    }
    time.sleep(0.2)
    return reply(route, '<think>The user wants two girls...</think>\n```json\n' + json.dumps(data, ensure_ascii=False) + '\n```\n希望有帮助！')


def handle_nai(route, request):
    if request.method == 'OPTIONS':
        return route.fulfill(status=204, headers=CORS)
    if 'subscription' in request.url:
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/json'},
                             body=json.dumps({'tier': 3, 'active': True, 'trainingStepsLeft': {'fixedTrainingStepsLeft': 5000, 'purchasedTrainingSteps': 0}}))
    body = json.loads(request.post_data or '{}')
    nai.append(body)
    buf = io.BytesIO()
    Image.new('RGB', (body['parameters']['width'], body['parameters']['height']), (60, 90, 200)).save(buf, 'PNG')
    sse = 'event: final\ndata: ' + json.dumps({'event_type': 'final', 'image': base64.b64encode(buf.getvalue()).decode()}) + '\n\n'
    return route.fulfill(status=200, headers={**CORS, 'content-type': 'text/event-stream'}, body=sse)


results = []


def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{detail}]' if detail and not cond else ''))


DRAFT = "import('/js/store.js').then(s => JSON.parse(JSON.stringify(s.state.draft)))"


def chips(page):
    return page.evaluate("""() => [...document.querySelectorAll('.as-group')].map(g => ({ title: g.querySelector('.as-group-title').textContent,
      items: [...g.querySelectorAll('.as-chip')].map(c => ({ text: c.querySelector('.chip-main').textContent, sub: c.querySelector('.chip-sub').textContent, off: c.classList.contains('off'), cls: c.className })) }))""")


def run(page):
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.evaluate("async () => { const s = await import('/js/store.js'); await s.saveSettings({ token: 'pst-test', confirmCost: false }); s.replaceDraft({ ...s.state.draft, prompt: '1girl' }); }")
    page.wait_for_timeout(600)

    # ---------- 1. offline, no AI configured ----------
    page.click('.assist-btn')
    page.wait_for_selector('.assistant')
    check('AI button hidden until configured', page.locator('.as-buttons .btn').count() == 1 and page.locator('.as-tip').count() == 1)
    check('apply disabled before converting', page.locator('.sheet-actions .btn').first.is_disabled())
    page.fill('.as-input', '一个穿着白色连衣裙戴草帽的女孩站在向日葵花田里，风吹头发，仰视角，量子纠缠')
    page.click('.as-buttons >> text=离线拆词')
    page.wait_for_selector('.as-chip')
    page.screenshot(path=f'{OUT}/20-offline.png')
    g = chips(page)
    texts = [i['text'] for i in g[0]['items']]
    check('offline: expected tags', all(t in texts for t in ['white dress', 'straw hat', '1girl', 'standing', 'sunflower', 'flower field', 'floating hair', 'wind', 'from below']), str(texts))
    check('offline: translations shown', any(i['sub'] for i in g[0]['items']))
    check('offline: unrecognised part reported', '量子纠缠' in page.locator('.as-miss').inner_text(), page.locator('.as-miss').inner_text() if page.locator('.as-miss').count() else 'none')
    page.locator('.as-chip', has_text='straw hat').click()
    page.click('.sheet-actions >> text=追加到提示词')
    page.wait_for_timeout(500)
    d = page.evaluate(DRAFT)
    check('offline append: added after existing, no duplicate 1girl', d['prompt'].startswith('1girl, white dress') and d['prompt'].count('1girl') == 1, d['prompt'])
    check('offline append: deselected tag left out', 'straw hat' not in d['prompt'] and 'from below' in d['prompt'], d['prompt'])
    check('offline made no network calls', len(llm) == 0)

    # autocomplete uses the phrase table
    inp = page.locator('.workbench .chip-input').first
    inp.click()
    inp.type('黑丝')
    page.wait_for_timeout(400)
    first = page.locator('.workbench .ac-item').first.inner_text()
    check('autocomplete: 黑丝 → black pantyhose first', 'black pantyhose' in first and '常用' in first, first)
    page.locator('.workbench .ac-item').first.click()
    page.wait_for_timeout(300)
    check('autocomplete pick added', 'black pantyhose' in page.evaluate(DRAFT)['prompt'])

    # ---------- 2. settings ----------
    page.click('.nav-item[data-tab=settings]')
    card = page.locator('.settings .card', has_text='AI 助手')
    card.locator('input[type=url]').fill('https://llm.test/v1/')
    card.locator('input[type=password]').fill('sk-wrong')
    card.locator('button', has_text='获取').click()
    page.wait_for_timeout(600)
    t = page.locator('#toast').inner_text()
    check('wrong key reported without leaking it', '拒绝了 Key' in t and 'sk-wrong' not in t, t)
    card.locator('input[type=password]').fill(KEY)
    card.locator('button', has_text='获取').click()
    page.wait_for_selector('.choice >> text=mock-large')
    page.click('.choice >> text=mock-large')
    page.wait_for_timeout(300)
    card.locator('button', has_text='测试').click()
    page.wait_for_timeout(700)
    check('test button works', '可用' in page.locator('#toast').inner_text(), page.locator('#toast').inner_text())
    card.scroll_into_view_if_needed()
    page.screenshot(path=f'{OUT}/21-ai-settings.png')
    st = page.evaluate("import('/js/store.js').then(s => s.state.settings)")
    check('settings saved', st['aiUrl'].rstrip('/') == 'https://llm.test/v1' and st['aiModel'] == 'mock-large' and st['aiKey'] == KEY, st['aiUrl'])
    check('ping went to /v1/chat/completions with the chosen model', llm[-1]['url'] == 'https://llm.test/v1/chat/completions' and llm[-1]['body']['model'] == 'mock-large', llm[-1]['url'])
    ep = page.evaluate("""import('/js/assist.js').then(a => { const r = {}; for (const u of ['https://api.deepseek.com', 'https://x.cn/v1/', 'https://x.cn/v1/chat/completions']) r[u] = a.aiEndpoint(u);
      try { a.aiEndpoint('http://x.cn'); r.http = 'accepted'; } catch (e) { r.http = 'refused'; } return r; })""")
    check('endpoint forms', ep == {'https://api.deepseek.com': 'https://api.deepseek.com/chat/completions', 'https://x.cn/v1/': 'https://x.cn/v1/chat/completions', 'https://x.cn/v1/chat/completions': 'https://x.cn/v1/chat/completions', 'http': 'refused'}, str(ep))

    # ---------- 3. AI conversion on V4.5 ----------
    page.click('.nav-item[data-tab=workbench]')
    page.locator('.workbench .scroll').evaluate('e => e.scrollTo(0, 0)')
    n = len(llm)
    page.click('.assist-btn')
    page.wait_for_selector('.assistant')
    check('AI button shown once configured', page.locator('.as-buttons .btn').count() == 2 and page.locator('.as-tip').count() == 0)
    page.fill('.as-input', '放学后的教室，夕阳，两个女孩牵着手。一个黑长直穿水手服在笑，另一个红发马尾戴眼镜，脸红着坐在窗边。不要帽子')
    page.click('.as-buttons >> text=AI 转换')
    page.wait_for_selector('.as-chip', timeout=15000)
    page.wait_for_timeout(300)
    page.screenshot(path=f'{OUT}/22-ai-result.png')
    check('two model calls (write, then repair)', len(llm) - n == 2, str(len(llm) - n))
    first_req, second_req = llm[n]['body'], llm[n + 1]['body']
    check('round 1 carries description and target model', '黑长直' in first_req['messages'][1]['content'] and 'V4.5' in first_req['messages'][1]['content'])
    check('V4.5 prompt forbids sentences', 'always ""' in first_req['messages'][0]['content'])
    table = json.loads(second_req['messages'][1]['content'].split('\n\n', 1)[1])
    asked = [r['tag'] for r in table]
    check('round 2 asks only about unknown tags', set(asked) == {'pointless filler', 'black long straight hair', 'mio (my original)', 'sitting by the window', 'quantum blorp'}, str(asked))
    check('round 2 offers candidates with translations', any('（' in c for c in table[asked.index('black long straight hair')]['candidates']))
    g = chips(page)
    by = {x['title']: {i['text']: i for i in x['items']} for x in g}
    titles = [x['title'] for x in g]
    check('groups: base, two characters, negative', titles == ['基础提示词', '角色：黑发女孩', '角色：红发女孩', '负面提示词'], str(titles))
    base = by['基础提示词']
    check('base cleaned: lowercase, underscores, braces, quality tag removed', set(base) == {'2girls', 'classroom', 'sunset', 'holding hands', 'night sky', 'window'}, str(list(base)))
    c1, c2 = by['角色：黑发女孩'], by['角色：红发女孩']
    check('invented tag split into real ones', all(t in c1 for t in ['black hair', 'long hair', 'straight hair']) and 'black long straight hair' not in c1 and 'totally invented' not in c1, str(list(c1)))
    check('repaired tags are marked', 'fixed' in c1['black hair']['cls'] and '修正' in c1['black hair']['sub'])
    check('kept name is selected but flagged', 'mio (my original)' in c1 and not c1['mio (my original)']['off'] and 'unsure' in c1['mio (my original)']['cls'])
    check('second invented tag repaired', 'sitting' in c2 and 'window' in c2 and 'sitting by the window' not in c2, str(list(c2)))
    check('unresolved tag is flagged and off by default', c2['quantum blorp']['off'] and '词典里没有' in c2['quantum blorp']['sub'])
    check('dropped tag removed', 'pointless filler' not in base)
    check('no sentence on V4.5', '补充句子' not in titles)
    page.click('.sheet-actions >> text=替换提示词')
    page.wait_for_timeout(500)
    d = page.evaluate(DRAFT)
    check('replace: base prompt', d['prompt'] == '2girls, classroom, sunset, holding hands, night sky, window', d['prompt'])
    check('replace: two characters created', [c['name'] for c in d['characters']] == ['黑发女孩', '红发女孩'] and d['characters'][0]['prompt'] == 'black hair, long hair, straight hair, serafuku, smile, mio (my original)', str([c['prompt'] for c in d['characters']]))
    check('replace: flagged tag not applied', 'quantum blorp' not in d['characters'][1]['prompt'] and d['characters'][1]['prompt'].endswith('sitting, window'), d['characters'][1]['prompt'])
    check('negative appended', d['negative'] == 'hat', d['negative'])
    page.screenshot(path=f'{OUT}/23-applied.png')

    # append again merges into the existing characters instead of adding more
    page.click('.assist-btn')
    page.wait_for_selector('.assistant')
    check('description remembered', '放学后' in page.input_value('.as-input'))
    page.click('.as-buttons >> text=AI 转换')
    page.wait_for_selector('.as-chip', timeout=15000)
    page.click('.sheet-actions >> text=追加到提示词')
    page.wait_for_timeout(500)
    d2 = page.evaluate(DRAFT)
    check('append: no duplicates, still two characters', d2['prompt'] == d['prompt'] and len(d2['characters']) == 2 and d2['characters'][0]['prompt'] == d['characters'][0]['prompt'] and d2['negative'] == 'hat', json.dumps([d2['characters'], d2['negative']], ensure_ascii=False))

    # ---------- 4. V5 gets a sentence; bad reply is reported ----------
    page.evaluate("import('/js/store.js').then(s => s.replaceDraft({ ...s.state.draft, model: 'nai-diffusion-5-full', characters: [], prompt: '', negative: '' }))")
    page.wait_for_timeout(400)
    page.click('.assist-btn')
    page.wait_for_selector('.assistant')
    page.click('.as-buttons >> text=AI 转换')
    page.wait_for_selector('.as-chip.sentence', timeout=15000)
    check('V5 prompt allows a sentence', 'one short English sentence' in llm[-2]['body']['messages'][0]['content'])
    page.click('.sheet-actions >> text=追加到提示词')
    page.wait_for_timeout(400)
    d = page.evaluate(DRAFT)
    check('V5: sentence appended to base prompt', d['prompt'].endswith('the red-haired girl sits to the left of the black-haired girl') and len(d['characters']) == 2, d['prompt'])
    page.click('.assist-btn')
    page.wait_for_selector('.assistant')
    page.fill('.as-input', '坏掉')
    page.click('.as-buttons >> text=AI 转换')
    page.wait_for_timeout(900)
    check('unparseable reply is reported', '看不懂' in page.locator('.as-status').inner_text(), page.locator('.as-status').inner_text())
    check('buttons usable again after an error', not page.locator('.as-buttons .btn').first.is_disabled())
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(400)

    # ---------- 5. Chinese in the prompt ----------
    page.evaluate("import('/js/store.js').then(s => s.replaceDraft({ ...s.state.draft, model: 'nai-diffusion-4-5-full', characters: [], prompt: '1girl, 穿着水手服的女孩, __动作__', negative: '' }))")
    page.wait_for_timeout(400)
    n_nai = len(nai)
    page.click('.gen-btn')
    page.wait_for_selector('.choice >> text=转成 tag')
    page.screenshot(path=f'{OUT}/24-chinese-warning.png')
    check('V4.5 + Chinese: nothing sent yet', len(nai) == n_nai)
    page.click('.choice >> text=转成 tag')
    page.wait_for_selector('.assistant')
    check('assistant opens with the Chinese part', page.input_value('.as-input') == '穿着水手服的女孩', page.input_value('.as-input'))
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(400)
    page.evaluate("import('/js/store.js').then(s => s.replaceDraft({ ...s.state.draft, model: 'nai-diffusion-5-full', prompt: '穿着水手服的女孩在窗边' }))")
    page.wait_for_timeout(400)
    page.click('.gen-btn')
    for _ in range(40):
        if len(nai) > n_nai:
            break
        page.wait_for_timeout(200)
    check('V5 + Chinese: generates without a warning, text sent as written', len(nai) == n_nai + 1 and nai[-1]['parameters']['prompt'].startswith('穿着水手服的女孩在窗边'), str(len(nai) - n_nai))
    page.wait_for_timeout(800)

    # ---------- 6. the key stays out of backups ----------
    page.click('.nav-item[data-tab=settings]')
    with page.expect_download() as dl:
        page.click('button:has-text("导出备份")')
        page.click('.sheet-actions >> text=导出')
    raw = open(dl.value.path(), 'rb').read()
    manifest = zipfile.ZipFile(io.BytesIO(raw)).read('manifest.json').decode()
    check('backup has no AI key or NovelAI token', KEY not in manifest and 'pst-test' not in manifest and 'aiKey' not in manifest and 'aiUrl' in manifest)


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
    ctx.add_init_script(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'dom_guard.js'), encoding='utf8').read())
    page = ctx.new_page()
    page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type == 'error' and 'status of 401' not in m.text else None)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.route('https://llm.test/**', handle_llm)
    page.route('https://image.novelai.net/**', handle_nai)
    page.route('https://api.novelai.net/**', handle_nai)
    try:
        run(page)
    except Exception as ex:
        print('CRASH', ex.__class__.__name__, str(ex)[:600])
        page.screenshot(path=f'{OUT}/fail.png')
        results.append(('crash', False))
    problems = page.evaluate('window.__domProblems') if not page.is_closed() else []
    if problems:
        print('DOM PROBLEMS', problems[:8]); errors.extend(problems)
    browser.close()
srv.shutdown()
print('ERRORS', errors)
failed = [n for n, ok in results if not ok]
print(f'{len(results) - len(failed)}/{len(results)} passed', 'FAILED: ' + ', '.join(failed) if failed else '')
sys.exit(1 if failed or errors else 0)
