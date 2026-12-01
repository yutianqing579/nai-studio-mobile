"""v1.6.0 checks: duplicate tags, V5 control tags, tag category colours, queue management (pause, hold,
recount, reorder, remove/undo, add-without-starting, restore after restart), 增强, 扩图, WebP metadata,
Vibe library (.naiv4vibe import / reuse / export / embedded Vibes) and NSFW blur. Uses a mocked NovelAI."""
import json, threading, http.server, socketserver, functools, io, base64, os, sys, time, gzip, random
from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.environ.get('WWW') or os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8803
GUARD = open(os.path.join(HERE, 'dom_guard.js'), encoding='utf8').read()
CORS = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*'}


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


def nai_png(params, color=(60, 90, 200)):
    w, h = params.get('width', 832), params.get('height', 1216)
    img = Image.new('RGB', (w, h), color)
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Description', params.get('prompt', ''))
    meta.add_text('Software', 'NovelAI')
    meta.add_text('Source', 'NovelAI Diffusion V4.5 4BDE2A90')
    comment = {k: v for k, v in params.items() if k not in ('image', 'mask', 'reference_image_multiple', 'director_reference_images')}
    meta.add_text('Comment', json.dumps(comment))
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=meta)
    return buf.getvalue()


def stealth_png(width, height, payload, color=(120, 80, 200)):
    img = Image.new('RGBA', (width, height), (*color, 255))
    data = gzip.compress(json.dumps(payload).encode())
    stream = b'stealth_pngcomp' + (len(data) * 8).to_bytes(4, 'big') + data
    px = img.load()
    i = 0
    for byte in stream:
        for bit in range(7, -1, -1):
            x, y = divmod(i, height)
            r, g, b, a = px[x, y]
            px[x, y] = (r, g, b, (a & 0xFE) | ((byte >> bit) & 1))
            i += 1
    return img


def png_bytes(img, **kw):
    buf = io.BytesIO()
    img.save(buf, 'PNG', **kw)
    return buf.getvalue()


requests = []
encodes = []
mock = {'delay': 0.03, 'status': 200}
# slow responses are simulated in the page, so the test driver is not blocked while a picture is "made"
SLOW_FETCH = r"""(() => { const of = window.fetch.bind(window); window.fetch = async (...a) => { const r = await of(...a);
  if (window.__delay && /novelai\.net\/ai\/generate/.test(String(a[0] && a[0].url || a[0]))) await new Promise(res => setTimeout(res, window.__delay)); return r; }; })();"""


def handle(route, request):
    if request.method == 'OPTIONS':
        return route.fulfill(status=204, headers=CORS)
    url = request.url
    if 'subscription' in url:
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/json'},
                             body=json.dumps({'tier': 3, 'active': True, 'trainingStepsLeft': {'fixedTrainingStepsLeft': 5000, 'purchasedTrainingSteps': 0}}))
    body = json.loads(request.post_data or '{}')
    if 'encode-vibe' in url:
        encodes.append(body)
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/octet-stream'}, body=b'ENC' * 400)
    if mock['status'] != 200:
        return route.fulfill(status=mock['status'], headers={**CORS, 'content-type': 'application/json'}, body=json.dumps({'message': 'nope'}))
    requests.append(body)
    color = (20, 220, 60) if body.get('action') == 'infill' else (200, 60, 60) if body.get('action') == 'img2img' else (60, 90, 200)
    png = nai_png(body['parameters'], color)
    sse = 'event: final\ndata: ' + json.dumps({'event_type': 'final', 'image': base64.b64encode(png).decode()}) + '\n\n'
    time.sleep(mock['delay'])
    return route.fulfill(status=200, headers={**CORS, 'content-type': 'text/event-stream'}, body=sse)


DRAFT = "import('/js/store.js').then(s => JSON.parse(JSON.stringify(s.state.draft)))"


def center(box):
    return box['x'] + box['width'] / 2, box['y'] + box['height'] / 2


def b64(n=1600, seed=1):
    random.seed(seed)
    return base64.b64encode(bytes(random.getrandbits(8) for _ in range(n))).decode()


def run(page):
    def wait_until(js, arg=None, timeout=30):
        end = time.time() + timeout
        while time.time() < end:
            if page.evaluate(js, arg):
                return True
            time.sleep(0.1)
        raise TimeoutError('wait_until: ' + js[:80])

    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.evaluate("""async () => { const s = await import('/js/store.js'); await (await import('/js/dict.js')).load();
      await s.saveSettings({ token: 'pst-test', confirmCost: false, promptMode: 'chips', showTranslation: true }); await s.refreshSubscription(); }""")

    def seed(prompt, **extra):
        page.evaluate("""async ([p, extra]) => { const s = await import('/js/store.js');
          s.replaceDraft({ ...s.state.draft, characters: [], vibes: [], precise: [], base: null, prompt: p, ...extra }); }""", [prompt, extra])
        page.wait_for_timeout(350)

    base = lambda: page.locator('.workbench .prompt-editor').first
    chip = lambda name, ed=None: (ed or base()).locator('.chip', has=page.locator('.chip-main', has_text=name)).first
    prompt = lambda: page.evaluate(DRAFT)['prompt']
    back = lambda: (page.evaluate('window.__onBack()'), page.wait_for_timeout(250))

    # ======================= duplicates =======================
    seed('red hair, smile, Red_Hair, {smile}, solo, (solo), outdoors', model='nai-diffusion-4-5-full')
    check('duplicates are marked', base().locator('.chip.dupe').count() == 3, str(base().locator('.chip.dupe').count()))
    check('… a copy with another weight is marked differently', base().locator('.chip.dupe.dupe-w').count() == 1)
    note = base().locator('.pe-notes .dupe-note').inner_text()
    check('the box says how many repeat', '有 3 个重复的 Tag' in note and '1 个权重不同' in note, note)
    base().locator('.pe-note-act', has_text='去掉重复的').click()
    page.wait_for_timeout(300)
    check('去掉重复的 keeps the first copy and different weights', prompt() == 'red hair, smile, {smile}, solo, outdoors', prompt())
    toast = page.locator('#toast.show').inner_text()
    check('… and offers undo', '去掉了 2 个重复的 Tag' in toast and '撤销' in toast, toast)
    page.locator('#toast .toast-act').click()
    page.wait_for_timeout(250)
    check('undo brings them back', prompt() == 'red hair, smile, Red_Hair, {smile}, solo, (solo), outdoors', prompt())
    x, y = center(chip('Red_Hair').bounding_box())
    page.mouse.click(x, y)
    page.wait_for_timeout(300)
    check('the tag editor says what it repeats', '和第 1 个「red hair」重复' in page.locator('.sheet-layer').inner_text())
    back()
    base().locator('.pe-head .icon-btn[title="切换为文本"]').click()
    page.wait_for_timeout(300)
    check('text mode shows the duplicate note too', '有 3 个重复的 Tag' in base().locator('.pe-notes').inner_text())
    base().locator('.pe-note-act', has_text='去掉重复的').click()
    page.wait_for_timeout(300)
    check('… and removes them there', prompt() == 'red hair, smile, {smile}, solo, outdoors' and base().locator('textarea.pe-text').input_value() == prompt(), prompt())
    base().locator('.pe-head .icon-btn[title="切换为 Tag"]').click()
    page.wait_for_timeout(250)
    page.evaluate("document.getElementById('toast').className = ''")

    # ======================= V5 control tags =======================
    seed('1girl, low complexity, transparent background, High_Complexity', model='nai-diffusion-5-full')
    ctl = base().locator('.chip.ctl')
    check('V5 control tags are recognised', ctl.count() == 3, str(ctl.count()))
    check('… with a V5 badge and a Chinese name', chip('low complexity').locator('.chip-v5').count() == 1 and '复杂度·低' in chip('low complexity').inner_text())
    check('two complexity levels clash', base().locator('.chip.ctl-clash').count() == 2 and '写了两档复杂度' in base().locator('.pe-notes').inner_text())
    x, y = center(chip('High_Complexity').bounding_box())
    page.mouse.click(x, y)
    page.wait_for_timeout(300)
    sh = page.locator('.sheet-layer')
    check('the tag editor explains the control tag', '控制词 · 复杂度·高' in sh.inner_text() and '改成官方写法' in sh.inner_text())
    sh.locator('.btn', has_text='改成官方写法').click()
    sh.locator('.btn.primary', has_text='完成').click()
    page.wait_for_timeout(300)
    check('改成官方写法 rewrites it', prompt() == '1girl, low complexity, transparent background, high complexity', prompt())
    check('the V5 button shows on V5', base().locator('.v5-btn').count() == 1)
    base().locator('.v5-btn').click()
    page.wait_for_timeout(300)
    sheet = page.locator('.sheet-layer')
    check('the picker shows the current ones as on', sheet.locator('.ctl-opt.on').count() == 3)
    sheet.locator('.ctl-opt', has_text='low complexity').click()
    page.wait_for_timeout(150)
    sheet.locator('.ctl-opt', has_text='ultra complexity').click()
    page.wait_for_timeout(150)
    check('picking a level replaces the other level in place', prompt() == '1girl, transparent background, ultra complexity', prompt())
    sheet.locator('.ctl-opt', has_text='transparent background').click()
    page.wait_for_timeout(150)
    sheet.locator('.ctl-opt', has_text='visual novel sprite').click()
    page.wait_for_timeout(150)
    check('tapping toggles the others', prompt() == '1girl, ultra complexity, visual novel sprite', prompt())
    back()
    page.locator('.workbench .prompt-editor').first.locator('.chip-input').fill('复杂')
    page.wait_for_timeout(400)
    ac = page.locator('.workbench .prompt-editor').first.locator('.ac-item')
    check('typing 复杂 suggests the complexity tags on V5', ac.count() >= 1 and ac.first.locator('.ac-cat.v5').count() == 1, ac.first.inner_text() if ac.count() else 'none')
    page.locator('.workbench .prompt-editor').first.locator('.chip-input').fill('')
    seed('1girl, high complexity', model='nai-diffusion-4-5-full')
    check('on V4.5 control tags are dimmed with a note', base().locator('.chip.ctl-off').count() == 1 and '只对 V5 有效' in base().locator('.pe-notes').inner_text())
    check('… and the V5 button is hidden', base().locator('.v5-btn').count() == 0)

    # ======================= category colours =======================
    seed('1girl, solo, red hair, school uniform, smile, outdoors, looking at viewer', model='nai-diffusion-4-5-full')
    cats = page.evaluate("""() => [...document.querySelector('.workbench .prompt-editor .chips').children].filter(c => c.classList.contains('chip')).map(c => [...c.classList].find(x => x.startsWith('cat-')) || '')""")
    check('tags are coloured by category', sum(1 for c in cats if c) >= 5 and len(set(c for c in cats if c)) >= 4, str(cats))
    pills = base().locator('.cat-pill')
    check('the legend lists the categories', pills.count() >= 4)
    pills.nth(1).click()
    page.wait_for_timeout(200)
    hl = page.evaluate("document.querySelector('.workbench .prompt-editor').dataset.hl")
    dim = page.evaluate("""(hl) => [...document.querySelectorAll('.workbench .prompt-editor .chips > .chip')].map(c => [c.classList.contains('cat-' + hl), getComputedStyle(c).opacity])""", hl)
    check('tapping a category dims the others', hl and all((o == '1') == on for on, o in dim), str(dim))
    page.screenshot(path=f'{OUT}/160-01-colors.png')
    pills.nth(1).click()
    page.evaluate("import('/js/store.js').then(s => s.saveSettings({ tagColors: false }))")
    page.wait_for_timeout(300)
    check('colours can be turned off', base().locator('.chip[class*="cat-"]').count() == 0 and base().locator('.cat-pill').count() == 0)
    page.evaluate("import('/js/store.js').then(s => s.saveSettings({ tagColors: true }))")

    # ======================= queue =======================
    seed('queue one', model='nai-diffusion-4-5-full')
    n0 = len(requests)
    gb = page.locator('.gen-btn')
    x, y = center(gb.bounding_box())
    page.mouse.move(x, y)
    page.mouse.down()
    page.wait_for_timeout(600)
    page.mouse.up()
    page.wait_for_timeout(300)
    page.locator('.sheet-layer .choice, .sheet-layer button', has_text='加入队列，先不开始').first.click()
    page.wait_for_timeout(500)
    q = page.evaluate("import('/js/store.js').then(s => s.queueSummary())")
    check('long press 生成 → 先不开始 queues without sending', q['paused'] and q['waiting'] == 1 and len(requests) == n0, str(q))
    check('… and 生成 now reads 加入队列', gb.inner_text().strip() == '加入队列')
    seed('queue two', model='nai-diffusion-4-5-full')
    page.locator('.counter .icon-btn').nth(1).click()
    gb.click()
    page.wait_for_timeout(400)
    q = page.evaluate("import('/js/store.js').then(s => s.queueSummary())")
    check('while paused 生成 only adds to the queue', q['waiting'] == 3 and len(requests) == n0, str(q))
    page.locator('.queue-bar .queue-text').click()
    page.wait_for_timeout(400)
    items = page.locator('.queue-item')
    check('the queue lists both batches in order', items.count() == 2 and 'queue one' in items.nth(0).inner_text() and 'queue two' in items.nth(1).inner_text())
    items.nth(1).locator('.icon-btn[title="往前"]').click()
    page.wait_for_timeout(200)
    check('a batch can be moved up', 'queue two' in page.locator('.queue-item').nth(0).inner_text())
    page.locator('.queue-item').nth(1).locator('.icon-btn[title="多一张"]').click()
    page.wait_for_timeout(200)
    check('the count of a batch can be raised', page.locator('.queue-item').nth(1).locator('.count-value').inner_text() == '2')
    page.locator('.queue-item').nth(0).locator('.icon-btn[title="暂缓"]').click()
    page.wait_for_timeout(200)
    check('a batch can be held', 'held' in page.locator('.queue-item').nth(0).get_attribute('class') and '暂缓' in page.locator('.queue-item').nth(0).inner_text())
    page.locator('.queue-item').nth(0).locator('.icon-btn[title="恢复"]').click()
    page.wait_for_timeout(200)
    page.locator('.queue-item').nth(1).locator('.icon-btn[title="移除"]').click()
    page.wait_for_timeout(250)
    check('a batch can be removed', page.locator('.queue-item').count() == 1)
    page.locator('#toast .toast-act').click()
    page.wait_for_timeout(250)
    check('… and put back with undo', page.locator('.queue-item').count() == 2 and 'queue one' in page.locator('.queue-item').nth(1).inner_text())
    page.screenshot(path=f'{OUT}/160-02-queue.png')
    # restart: the waiting batches come back, paused
    page.wait_for_timeout(600)
    page.reload()
    page.wait_for_selector('.bottom-nav')
    page.wait_for_timeout(600)
    q = page.evaluate("import('/js/store.js').then(s => s.queueSummary())")
    check('after a restart the queue is still there, paused', q['paused'] and q['waiting'] == 4 and len(requests) == n0, str(q))
    check('… and the bar says so', '队列已暂停' in page.locator('.queue-bar').inner_text())
    page.locator('.queue-bar .btn', has_text='继续').click()
    wait_until("() => import('/js/store.js').then(s => s.queueSummary().active === 0)", timeout=30000 / 1000)
    order = [r['parameters']['prompt'].split(',')[0] for r in requests[n0:]]
    check('继续 runs them in the new order', order == ['queue two', 'queue two', 'queue one', 'queue one'], str(order))
    # pause while running: the current one finishes, the rest wait
    seed('queue three', model='nai-diffusion-4-5-full')
    page.evaluate('window.__delay = 1500')
    n1 = len(requests)
    page.evaluate("import('/js/store.js').then(s => { s.enqueue(s.state.draft, 3); })")
    page.wait_for_timeout(200)
    bar_text = page.locator('.queue-bar').inner_text()
    check('while generating the queue bar shows no stray "null"', 'null' not in bar_text and '暂停' in bar_text and '停止' in bar_text, bar_text)
    page.locator('.queue-bar .btn', has_text='暂停').click()
    page.wait_for_timeout(1800)
    q = page.evaluate("import('/js/store.js').then(s => s.queueSummary())")
    check('暂停 lets the current picture finish and keeps the rest', len(requests) - n1 == 1 and q['waiting'] == 2 and not q['running'], f'{len(requests) - n1} {q}')
    page.locator('.queue-bar .btn', has_text='停止').click()
    page.wait_for_timeout(250)
    check('停止 cancels what waits', page.evaluate("import('/js/store.js').then(s => s.queueSummary().waiting)") == 0)
    page.locator('#toast .toast-act').click()
    page.wait_for_timeout(250)
    check('… with undo', page.evaluate("import('/js/store.js').then(s => s.queueSummary().waiting)") == 2)
    # a bad token pauses instead of failing everything
    page.evaluate('window.__delay = 0')
    page.wait_for_timeout(1600)
    mock['status'] = 401
    page.evaluate("import('/js/store.js').then(s => s.resumeQueue())")
    page.wait_for_timeout(1200)
    q = page.evaluate("import('/js/store.js').then(s => s.queueSummary())")
    check('a rejected token pauses the queue and keeps the rest', q['paused'] and q['waiting'] == 1, str(q))
    mock['status'] = 200
    page.evaluate("import('/js/store.js').then(s => { s.cancelQueued(); s.resumeQueue(); })")
    page.evaluate('window.__delay = 0')

    # ======================= 增强 =======================
    seed('1girl, enhance me', model='nai-diffusion-4-5-full', steps=23)
    page.evaluate("import('/js/store.js').then(s => s.enqueue(s.state.draft, 1))")
    wait_until("() => import('/js/store.js').then(s => s.queueSummary().active === 0)", timeout=15000 / 1000)
    page.wait_for_timeout(300)
    sid = page.evaluate("import('/js/store.js').then(s => s.state.images[0].id)")
    page.evaluate("async (id) => { const s = await import('/js/store.js'); (await import('/js/enhance.js')).openEnhance(s.imageById(id)); }", sid)
    page.wait_for_selector('.sheet-layer .enhance')
    page.wait_for_timeout(400)
    seg = page.locator('.sheet-layer .enhance .seg').nth(1)
    check('standard sizes offer 1× and 1.5×', seg.locator('button').all_inner_texts() == ['1×', '1.5×'], str(seg.locator('button').all_inner_texts()))
    check('the steps start from the workbench', page.locator('.sheet-layer .enh-steps .count-value').inner_text() == '23')
    page.locator('.sheet-layer .enhance .seg').nth(0).locator('button', has_text='4').click()
    page.wait_for_timeout(300)
    info = page.locator('.sheet-layer .enh-info').inner_text()
    check('the size it sends is shown', '1280×1856' in info, info)
    n0 = len(requests)
    page.locator('.sheet-layer .btn.primary', has_text='开始增强').click()
    wait_until("(id) => import('/js/store.js').then(s => s.state.images[0].id !== id && s.state.images[0].name === '增强')", sid, timeout=15000 / 1000)
    r = requests[n0]
    p = r['parameters']
    check('增强 sends img2img with the magnitude\'s strength', r['action'] == 'img2img' and p['strength'] == 0.6 and p['noise'] == 0, f"{r['action']} {p.get('strength')} {p.get('noise')}")
    check('… at the larger size', (p['width'], p['height']) == (1280, 1856), str((p['width'], p['height'])))
    check('… with the official prompt addition', p['prompt'].endswith(', -2::upscaled, blurry::,'), p['prompt'][-40:])
    check('… its own prompt and steps', p['prompt'].startswith('1girl, enhance me') and p['steps'] == 23)
    rec = page.evaluate("import('/js/store.js').then(s => { const r = s.state.images[0]; return { parent: r.parentId, w: r.width, h: r.height, base: r.draft?.base } })")
    check('the result is stored as a new picture under the original', rec['parent'] == sid and rec['w'] == 1280 and rec['base'] is None, str(rec))
    # V5 Max
    page.evaluate("""async () => { const e = await import('/js/enhance.js'); const s = await import('/js/store.js');
      const d = { ...s.state.draft, model: 'nai-diffusion-5-full' };
      const built = await e.buildEnhance(d, s.helpers, { blob: new Blob([]), width: 832, height: 1216, seed: 5 }, { magnitude: 1, scale: 'max', dryRun: true });
      window.__max = { up: built.request.parameters.upscaled_enhance, w: built.request.parameters.width, res: built.result, price: e.maxEnhanceTargetSize(832, 1216), scales: e.enhanceScales(832, 1216, 'nai-diffusion-5-full') }; }""")
    mx = page.evaluate('window.__max')
    check('V5 offers Max', mx['scales'] == [1, 1.5, 'max'], str(mx['scales']))
    check('Max asks NovelAI to upscale, keeps the source size and is priced at about 3 MP', mx['up'] is True and mx['w'] == 832 and mx['res'] == {'width': 1467, 'height': 2144} and mx['price'] == {'width': 1440, 'height': 2144}, str(mx))
    v4 = page.evaluate("import('/js/enhance.js').then(e => e.enhanceScales(832, 1216, 'nai-diffusion-4-full'))")
    check('V4 cannot enhance', v4 == [])

    # ======================= 扩图 =======================
    core = page.evaluate("""async () => { const c = await import('/js/outpaintcore.js');
      return { r169: c.ratioEdges(832, 1216, 16/9), r11: c.ratioEdges(832, 1216, 1), whole: c.outpaintSteps({ width: 832, height: 1216 }, { left: 192, right: 192, top: 0, bottom: 0 }, 'whole').map(s => [s.rect, s.size]),
        edges: c.outpaintSteps({ width: 832, height: 1216 }, { left: 192, right: 192, top: 0, bottom: 0 }, 'edges').map(s => s.rect) }; }""")
    check('ratios that need more than double are not offered', core['r169'] is None)
    check('1:1 grows both sides evenly', core['r11'] == {'top': 0, 'bottom': 0, 'left': 192, 'right': 192}, str(core['r11']))
    check('whole: one request scaled to a megapixel', core['whole'] == [[{'x': 0, 'y': 0, 'width': 1216, 'height': 1216}, {'width': 1024, 'height': 1024}]], str(core['whole']))
    check('edges: one strip per edge with some picture next to it', core['edges'] == [{'x': 0, 'y': 0, 'width': 384, 'height': 1216}, {'x': 832, 'y': 0, 'width': 384, 'height': 1216}], str(core['edges']))
    page.evaluate("async (id) => { const s = await import('/js/store.js'); (await import('/js/outpaint.js')).openOutpaint(s.imageById(id)); }", sid)
    page.wait_for_selector('.outpaint-layer.open')
    page.wait_for_timeout(500)
    hb = page.locator('.op-handle.right').bounding_box()
    x, y = center(hb)
    page.mouse.move(x, y)
    page.mouse.down()
    for k in range(1, 9):
        page.mouse.move(x + k * 6, y)
        page.wait_for_timeout(15)
    page.mouse.up()
    page.wait_for_timeout(400)
    size = page.locator('.op-size').inner_text()
    grown = int(size.split('右 ')[1]) if '右 ' in size else 0
    check('dragging an edge grows the canvas in steps of 64', grown > 0 and grown % 64 == 0, size)
    check('one edge is drawn as its own block', page.locator('.op-mode .seg button.active').inner_text().strip() == '按边分块')
    page.locator('.op-ratios .mini', has_text='1:1').click()
    page.wait_for_timeout(400)
    check('the ratio button sets both edges', '左 192 · 右 192' in page.locator('.op-size').inner_text())
    check('16:9 is greyed out for this picture', page.locator('.op-ratios .mini', has_text='16:9').is_disabled())
    page.locator('.op-mode .seg button', has_text='按边分块').click()
    page.wait_for_timeout(500)
    check('the price is shown before sending', 'Anlas' in page.locator('.op-cost').inner_text() or '免费' in page.locator('.op-cost').inner_text(), page.locator('.op-cost').inner_text())
    page.screenshot(path=f'{OUT}/160-03-outpaint.png')
    page.locator('.ip-next .btn').click()
    page.wait_for_selector('.sheet-layer .ip-prompts')
    page.wait_for_timeout(400)
    check('the prompt sheet warns about copying the old prompt', '再画出一个人' in page.locator('.sheet-layer').inner_text())
    n0 = len(requests)
    page.locator('.sheet-layer .btn.primary', has_text='开始扩图').click()
    wait_until("() => import('/js/store.js').then(s => s.state.images[0].name === '扩图')", timeout=30000 / 1000)
    reqs = requests[n0:]
    check('按边分块 sends one infill per edge', len(reqs) == 2 and all(r['action'] == 'infill' and r['model'] == 'nai-diffusion-4-5-full-inpainting' for r in reqs), str([(r['action'], r['model']) for r in reqs]))
    m0 = Image.open(io.BytesIO(base64.b64decode(reqs[0]['parameters']['mask']))).convert('L')
    mw, mh = m0.size
    check('the mask covers the new strip and leaves the picture', m0.getpixel((5, mh // 2)) > 200 and m0.getpixel((mw - 5, mh // 2)) < 50, f'{m0.getpixel((5, mh // 2))} {m0.getpixel((mw - 5, mh // 2))}')
    out = page.evaluate("""async () => { const s = await import('/js/store.js'); const r = s.state.images[0]; const b = await s.pngBytes(r.id);
      const bmp = await createImageBitmap(new Blob([b])); const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
      const x = c.getContext('2d'); x.drawImage(bmp, 0, 0); const px = (a, b) => [...x.getImageData(a, b, 1, 1).data];
      return { w: r.width, h: r.height, left: px(20, 600), mid: px(608, 600), right: px(1196, 600), parent: r.parentId }; }""")
    check('the result is 1216×1216', out['w'] == 1216 and out['h'] == 1216, str(out))
    check('new strips are drawn, the picture is untouched', out['left'][1] > 180 and out['right'][1] > 180 and out['mid'][2] > 180 and out['mid'][1] < 120, str(out))
    check('… saved under the original', out['parent'] == sid)

    # ======================= WebP =======================
    payload = {'Description': 'webp girl, silver hair', 'Software': 'NovelAI', 'Source': 'NovelAI Diffusion V4.5 4BDE2A90',
               'Comment': json.dumps({'prompt': 'webp girl, silver hair', 'uc': 'lowres', 'seed': 777, 'steps': 26, 'scale': 5, 'sampler': 'k_euler', 'width': 512, 'height': 768})}
    img = stealth_png(512, 768, payload)
    buf = io.BytesIO()
    img.save(buf, 'WEBP', lossless=True)
    open('/tmp/nai.webp', 'wb').write(buf.getvalue())
    lossy = io.BytesIO()
    img.save(lossy, 'WEBP', quality=90, alpha_quality=100)
    open('/tmp/nai-lossy.webp', 'wb').write(lossy.getvalue())
    st = page.evaluate("""async (list) => { const png = await import('/js/png.js'); const out = [];
      for (const b of list) { const bytes = Uint8Array.from(atob(b), c => c.charCodeAt(0)); const p = await png.toPngBytes(bytes);
        const info = await png.readPngDeep(p); out.push(info ? png.metaToDraft(info)?.prompt : null); } return out; }""",
                       [base64.b64encode(buf.getvalue()).decode(), base64.b64encode(lossy.getvalue()).decode()])
    check('a WebP with hidden NovelAI info is read (lossless)', st[0] == 'webp girl, silver hair', str(st))
    check('… and with lossy colours but an exact alpha channel', st[1] == 'webp girl, silver hair', str(st))
    page.click('.nav-item[data-tab=library]')
    page.wait_for_timeout(300)
    fc = None
    with page.expect_file_chooser() as fc_info:
        page.locator('.library .icon-btn[title="导入图片"]').click()
    fc_info.value.set_files('/tmp/nai.webp')
    wait_until("() => import('/js/store.js').then(s => s.state.images[0].prompt === 'webp girl, silver hair')", timeout=15000 / 1000)
    rec = page.evaluate("import('/js/store.js').then(s => ({ meta: s.state.images[0].hasMeta, seed: s.state.images[0].seed }))")
    check('importing a WebP into the library keeps its prompt and seed', rec['meta'] and rec['seed'] == 777, str(rec))
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(300)
    with page.expect_file_chooser() as fc_info:
        page.locator('.workbench .icon-btn[title="读图"]').click()
    fc_info.value.set_files('/tmp/nai.webp')
    page.wait_for_selector('.sheet-layer')
    page.wait_for_timeout(300)
    check('读图 accepts a WebP', '读到了生成信息' in page.locator('.sheet-layer').inner_text())
    page.locator('.sheet-layer button', has_text='载入工作台').first.click()
    page.wait_for_timeout(400)
    check('… and loads its prompt', prompt() == 'webp girl, silver hair', prompt())

    # ======================= Vibe library =======================
    enc45 = b64(1800, 3)
    single = {'identifier': 'novelai-vibe-transfer', 'version': 1, 'type': 'encoding', 'id': 'x', 'name': '蓝色水彩',
              'encodings': {'v4-5full': {'abc': {'encoding': enc45, 'params': {'information_extracted': 0.8}}}},
              'importInfo': {'model': 'nai-diffusion-4-5-full', 'information_extracted': 0.8, 'strength': 0.55}}
    imgdoc = {'identifier': 'novelai-vibe-transfer', 'version': 1, 'type': 'image', 'id': 'y', 'name': '夕阳',
              'image': base64.b64encode(png_bytes(Image.new('RGB', (256, 256), (240, 120, 40)))).decode(), 'encodings': {}, 'importInfo': {'strength': 0.6}}
    bundle = {'identifier': 'novelai-vibe-transfer-bundle', 'version': 1, 'vibes': [imgdoc, {'identifier': 'bad'}]}
    open('/tmp/blue.naiv4vibe', 'w').write(json.dumps(single))
    open('/tmp/set.naiv4vibebundle', 'w').write(json.dumps(bundle))
    page.click('.nav-item[data-tab=materials]')
    page.wait_for_timeout(300)
    page.locator('.materials .seg button', has_text='Vibe').click()
    page.wait_for_timeout(300)
    check('the Vibe tab starts empty with an import button', 'Vibe 库是空的' in page.locator('.materials').inner_text())
    with page.expect_file_chooser() as fc_info:
        page.locator('.materials .btn', has_text='导入 Vibe 文件或图片').click()
    fc_info.value.set_files(['/tmp/blue.naiv4vibe', '/tmp/set.naiv4vibebundle'])
    page.wait_for_selector('.materials .vibe-row')
    page.wait_for_timeout(400)
    rows = page.locator('.materials .vibe-row')
    toast = page.locator('#toast').inner_text()
    check('a .naiv4vibe and a bundle import (the broken entry is skipped)', rows.count() == 2 and '导入了 2 个 Vibe' in toast and '跳过 1 个' in toast, f'{rows.count()} {toast}')
    check('entries say what they carry', '只有编码' in page.locator('.vibe-row', has_text='蓝色水彩').inner_text() and '带原图' in page.locator('.vibe-row', has_text='夕阳').inner_text())
    with page.expect_file_chooser() as fc_info:
        page.locator('.materials .btn', has_text='导入 Vibe 文件或图片').click()
    fc_info.value.set_files(['/tmp/blue.naiv4vibe'])
    page.wait_for_timeout(600)
    check('importing the same Vibe again is skipped', rows.count() == 2 and '已经有了' in page.locator('#toast').inner_text())
    seed('vibe test', model='nai-diffusion-4-5-full')
    page.click('.nav-item[data-tab=materials]')
    page.wait_for_timeout(200)
    page.locator('.vibe-row', has_text='蓝色水彩').click()
    page.wait_for_timeout(300)
    page.locator('.sheet-layer button', has_text='用在工作台').first.click()
    page.wait_for_timeout(500)
    d = page.evaluate(DRAFT)
    check('用在工作台 adds it with its strength and fixed information', len(d['vibes']) == 1 and d['vibes'][0]['vibe'].startswith('vib_') and d['vibes'][0]['strength'] == 0.55 and d['vibes'][0]['info'] == 0.8, str(d['vibes']))
    check('… and opens the workbench', page.locator('.workbench.active, .view.workbench.active').count() == 1)
    est = page.locator('.estimate').inner_text()
    check('no encoding is charged for it', '免费' in est or est.startswith('0') or 'Anlas' in est, est)
    n0, e0 = len(requests), len(encodes)
    page.evaluate("import('/js/store.js').then(s => s.enqueue(s.state.draft, 1))")
    wait_until("() => import('/js/store.js').then(s => s.queueSummary().active === 0)", timeout=15000 / 1000)
    p = requests[n0]['parameters']
    check('generating sends the stored encoding, no new encode', p['reference_image_multiple'] == [enc45] and p['reference_information_extracted_multiple'] == [0.8] and len(encodes) == e0, f"{len(encodes) - e0}")
    page.evaluate("import('/js/store.js').then(s => s.setDraft({ model: 'nai-diffusion-4-5-curated' }))")
    page.wait_for_timeout(500)
    err = page.evaluate("import('/js/store.js').then(s => s.estimateDraft().then(() => 'ok', e => e.message))")
    check('a model it has no encoding for says so', '没有 V4.5 Curated 的编码' in err, err)
    page.evaluate("import('/js/store.js').then(s => s.setDraft({ model: 'nai-diffusion-4-5-full', vibes: [] }))")
    # the picture entry: encoded once, then reused
    page.click('.nav-item[data-tab=materials]')
    page.wait_for_timeout(200)
    page.locator('.vibe-row', has_text='夕阳').click()
    page.wait_for_timeout(300)
    page.locator('.sheet-layer button', has_text='用在工作台').first.click()
    page.wait_for_timeout(400)
    e0 = len(encodes)
    for _ in range(2):
        page.evaluate("import('/js/store.js').then(s => s.enqueue(s.state.draft, 1))")
        wait_until("() => import('/js/store.js').then(s => s.queueSummary().active === 0)", timeout=15000 / 1000)
    entry = page.evaluate("import('/js/store.js').then(s => s.state.materials.find(m => m.name === '夕阳'))")
    check('an entry with its picture is encoded once and kept', len(encodes) - e0 == 1 and 'v4-5full' in entry['encodings'], f"{len(encodes) - e0} {list(entry['encodings'])}")
    # export
    page.click('.nav-item[data-tab=materials]')
    page.wait_for_timeout(200)
    page.locator('.vibe-row', has_text='夕阳').click()
    page.wait_for_timeout(300)
    with page.expect_download() as dl:
        page.locator('.sheet-layer button', has_text='导出 .naiv4vibe 文件').first.click()
    doc = json.loads(open(dl.value.path(), encoding='utf8').read())
    check('export writes a .naiv4vibe NovelAI can read', dl.value.suggested_filename == '夕阳.naiv4vibe' and doc['identifier'] == 'novelai-vibe-transfer' and doc['type'] == 'image' and doc['image'] and 'v4-5full' in doc['encodings'], dl.value.suggested_filename)
    # delete while in use
    page.locator('.vibe-row', has_text='夕阳').click()
    page.wait_for_timeout(300)
    page.locator('.sheet-layer button', has_text='删除').first.click()
    page.wait_for_timeout(300)
    page.locator('.sheet-layer .btn', has_text='删除').last.click()
    page.wait_for_timeout(400)
    check('deleting an entry in use takes it out of the workbench', page.evaluate(DRAFT)['vibes'] == [] and page.locator('.vibe-row').count() == 1)
    page.locator('#toast .toast-act').click()
    page.wait_for_timeout(400)
    check('… and undo puts both back', len(page.evaluate(DRAFT)['vibes']) == 1 and page.locator('.vibe-row').count() == 2)
    cleaned = page.evaluate("""async () => { const st = await import('/js/storage.js'); const s = await import('/js/store.js'); await st.cleanupOrphans();
      const key = s.state.materials.find(m => m.name === '夕阳').imageKey; const db = await import('/js/db.js'); return !!(await db.get('blobs', key)); }""")
    check('cleanup keeps the pictures of Vibe entries', cleaned)
    # backups carry the library's pictures
    page.click('.nav-item[data-tab=settings]')
    page.wait_for_timeout(300)
    with page.expect_download() as dl:
        page.click('button:has-text("导出备份")')
        page.click('.sheet-actions >> text=导出')
    import zipfile
    zdata = open(dl.value.path(), 'rb').read()
    open('/tmp/b16.zip', 'wb').write(zdata)
    key = page.evaluate("import('/js/store.js').then(s => s.state.materials.find(m => m.name === '夕阳').imageKey)")
    names = zipfile.ZipFile(io.BytesIO(zdata)).namelist()
    check('the backup holds the Vibe library pictures', f'refs/{key}' in names, str([n for n in names if n.startswith('refs/')]))
    page.evaluate("(k) => import('/js/db.js').then(db => db.del('blobs', k))", key)
    with page.expect_file_chooser() as fc_info:
        page.click('button:has-text("从备份恢复")')
    fc_info.value.set_files('/tmp/b16.zip')
    page.wait_for_selector('.sheet-actions >> text=合并')
    page.click('.sheet-actions >> text=合并')
    wait_until("(k) => import('/js/db.js').then(db => db.get('blobs', k)).then(r => !!r?.png)", key, timeout=20)
    check('restoring a backup brings the picture back', True)

    # Vibes written into a picture
    enc_img = b64(1500, 9)
    comment = {'prompt': 'with vibe', 'uc': 'lowres', 'seed': 3, 'steps': 28, 'scale': 5, 'sampler': 'k_euler', 'width': 512, 'height': 768,
               'reference_image_multiple': [enc_img], 'reference_strength_multiple': [0.4], 'reference_information_extracted_multiple': [0.7]}
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Description', 'with vibe')
    meta.add_text('Source', 'NovelAI Diffusion V4.5 4BDE2A90')
    meta.add_text('Comment', json.dumps(comment))
    open('/tmp/vibe-img.png', 'wb').write(png_bytes(Image.new('RGB', (512, 768), (10, 10, 10)), pnginfo=meta))
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(300)
    with page.expect_file_chooser() as fc_info:
        page.locator('.workbench .icon-btn[title="读图"]').click()
    fc_info.value.set_files('/tmp/vibe-img.png')
    page.wait_for_selector('.sheet-layer')
    page.wait_for_timeout(300)
    page.locator('.sheet-layer button', has_text='载入工作台').first.click()
    page.wait_for_timeout(600)
    d = page.evaluate(DRAFT)
    check('Vibes NovelAI wrote into a picture come along when it is loaded', d['prompt'] == 'with vibe' and len(d['vibes']) == 1 and d['vibes'][0]['strength'] == 0.4 and d['vibes'][0]['info'] == 0.7, str(d['vibes']))
    check('… and land in the Vibe library', page.evaluate("import('/js/store.js').then(s => s.state.materials.filter(m => m.kind === 'vibe').length)") == 3)

    # ======================= NSFW blur =======================
    page.evaluate("""async () => { const s = await import('/js/store.js');
      const mk = async (p) => { const c = document.createElement('canvas'); c.width = 64; c.height = 96; c.getContext('2d').fillRect(0, 0, 64, 96);
        const b = await new Promise(r => c.toBlob(r, 'image/png')); const r = await s.addImage(new Uint8Array(await b.arrayBuffer()), { source: 'import', name: p }); await s.updateImages([r.id], { prompt: p }); return r.id; };
      window.__ids = { clean: await mk('1girl, smile'), lewd: await mk('1girl, Completely_Nude, smile'), neg: await mk('1girl, -1::nsfw::') }; }""")
    page.click('.nav-item[data-tab=library]')
    page.wait_for_timeout(500)
    tile = lambda key: page.locator(f".library .tile:has(img[data-id='{page.evaluate('window.__ids')[key]}'])")
    check('the library header shows no stray "null"', 'null' not in page.locator('.library .lib-top').inner_text())
    check('nothing is blurred while the switch is off', page.locator('.library .tile.blurred').count() == 0 and page.locator('.library .icon-btn[title="暂时显示全部"]').count() == 0)
    page.click('.nav-item[data-tab=settings]')
    page.wait_for_timeout(300)
    card = page.locator('.blur-card')
    card.scroll_into_view_if_needed()
    card.locator('.toggle').first.click()
    page.wait_for_timeout(400)
    check('turning the switch on shows the options', '只模糊 NSFW' in card.inner_text() and '敏感词' in card.inner_text())
    page.click('.nav-item[data-tab=library]')
    page.wait_for_timeout(500)
    check('sensitive pictures are blurred', 'blurred' in tile('lewd').get_attribute('class'))
    check('… clean ones are not, nor a negative-weighted word', 'blurred' not in tile('clean').get_attribute('class') and 'blurred' not in tile('neg').get_attribute('class'))
    page.screenshot(path=f'{OUT}/160-04-blur.png')
    page.locator('.library .icon-btn[title="暂时显示全部"]').click()
    page.wait_for_timeout(300)
    check('the eye button shows everything for now', page.locator('.library .tile.blurred').count() == 0)
    page.locator('.library .icon-btn[title="恢复模糊"]').click()
    page.wait_for_timeout(300)
    tile('lewd').click()
    page.wait_for_selector('.detail-layer')
    page.wait_for_timeout(400)
    check('the big picture is blurred with a hint', page.locator('.detail-img-wrap.blurred .blur-cover').count() == 1)
    page.locator('.detail-img-wrap').click()
    page.wait_for_timeout(300)
    check('one tap shows it', page.locator('.detail-img-wrap.blurred').count() == 0 and page.locator('.viewer').count() == 0)
    page.locator('.detail-layer .icon-btn[title="更多"]').click()
    page.wait_for_timeout(300)
    check('the menu says why it counts as sensitive', '因为有「completely nude」' in page.locator('.sheet-layer').inner_text())
    page.locator('.sheet-layer button', has_text='标为不敏感').first.click()
    page.wait_for_timeout(300)
    back()
    check('marking it 不敏感 keeps it clear', page.evaluate("(id) => import('/js/store.js').then(s => s.imageById(id).nsfw)", page.evaluate('window.__ids')['lewd']) is False)
    page.evaluate("""async () => { const s = await import('/js/store.js'); await s.saveSettings({ nsfwWords: ['smile'] }); }""")
    page.wait_for_timeout(400)
    check('custom words are used', 'blurred' in tile('clean').get_attribute('class'))
    page.evaluate("""async () => { const s = await import('/js/store.js'); await s.saveSettings({ nsfwWords: null, nsfwMode: 'all' }); }""")
    page.wait_for_timeout(400)
    check('全部模糊 blurs every picture (except the one already tapped open)', page.locator('.library .tile.blurred').count() == page.locator('.library .tile').count() - 1, f"{page.locator('.library .tile.blurred').count()} / {page.locator('.library .tile').count()}")
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(500)
    check('the workbench picture is blurred too', page.locator('.stage-img.blurred').count() == 1)
    page.evaluate("import('/js/store.js').then(s => s.saveSettings({ nsfwBlur: false, nsfwMode: 'nsfw' }))")
    page.wait_for_timeout(300)
    check('switching off clears all blur', page.locator('.blurred').count() == 0)

    problems = page.evaluate('window.__domProblems')
    check('nothing stray turned into text (arrays, objects, null)', not problems, '; '.join(problems[:5]))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN', accept_downloads=True)
    ctx.add_init_script(GUARD)
    ctx.add_init_script(SLOW_FETCH)
    page = ctx.new_page()
    page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type == 'error' and 'Failed to load resource' not in m.text else None)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.route('https://image.novelai.net/**', handle)
    page.route('https://api.novelai.net/**', handle)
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
