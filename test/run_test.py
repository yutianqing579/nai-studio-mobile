import json, threading, http.server, socketserver, functools, io, base64, zipfile, sys, os, time
from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright

WWW = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'www')
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8771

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

requests = []

def make_png(params, color=(200, 120, 160), size=None):
    w = params.get('width', 832); h = params.get('height', 1216)
    if size: w, h = size
    img = Image.new('RGB', (w, h), color)
    # simple gradient so thumbnails are visible
    px = img.load()
    for y in range(0, h, 4):
        for x in range(0, w, 4):
            c = (int(80 + 150 * x / w), int(60 + 120 * y / h), color[2])
            for dy in range(4):
                for dx in range(4):
                    if x + dx < w and y + dy < h:
                        px[x + dx, y + dy] = c
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Title', 'NovelAI generated image')
    meta.add_text('Description', params.get('prompt', ''))
    meta.add_text('Software', 'NovelAI')
    meta.add_text('Source', 'NovelAI Diffusion V4.5 4BDE2A90')
    comment = dict(params)
    comment.pop('image', None)
    comment['uc'] = params.get('negative_prompt', '')
    meta.add_text('Comment', json.dumps(comment))
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=meta)
    return buf.getvalue()

CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
}

def handle(route, request):
    if request.method == 'OPTIONS':
        return route.fulfill(status=204, headers=CORS)
    url = request.url
    auth = request.headers.get('authorization', '')
    if 'subscription' in url:
        if auth != 'Bearer pst-test':
            return route.fulfill(status=401, headers={**CORS, 'content-type': 'application/json'}, body='{"message":"bad token"}')
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/json'},
                             body=json.dumps({'tier': 3, 'active': True, 'trainingStepsLeft': {'fixedTrainingStepsLeft': 10000, 'purchasedTrainingSteps': 234}}))
    body = json.loads(request.post_data or '{}')
    requests.append({'url': url, 'body': body})
    if url.endswith('/ai/generate-image-stream'):
        png = make_png(body['parameters'])
        sse = 'event: intermediate\ndata: {"event_type":"intermediate","step_ix":3}\n\n'
        sse += 'event: final\ndata: ' + json.dumps({'event_type': 'final', 'image': base64.b64encode(png).decode()}) + '\n\n'
        time.sleep(0.6)
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'text/event-stream'}, body=sse)
    if url.endswith('/ai/augment-image'):
        zb = io.BytesIO()
        with zipfile.ZipFile(zb, 'w') as z:
            z.writestr('image_0.png', make_png({'width': body['width'], 'height': body['height'], 'prompt': 'director'}, (90, 200, 120)))
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/x-zip-compressed'}, body=zb.getvalue())
    if url.endswith('/ai/encode-vibe'):
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/octet-stream'}, body=b'VIBE' * 100)
    return route.fulfill(status=404, headers=CORS, body='{}')

errors = []
def run(page):
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.wait_for_timeout(1500)
    page.screenshot(path=f'{OUT}/01-workbench.png')

    # settings: token
    page.click('.nav-item[data-tab=settings]')
    page.fill('.settings input[type=password]', 'pst-test')
    page.click('button:has-text("测试连接")')
    page.wait_for_timeout(800)
    page.screenshot(path=f'{OUT}/02-settings.png')

    # workbench: add tag via chinese autocomplete
    page.click('.nav-item[data-tab=workbench]')
    inp = page.locator('.workbench .chip-input').first
    inp.click()
    inp.type('长发')
    page.wait_for_timeout(400)
    page.screenshot(path=f'{OUT}/03-autocomplete.png')
    page.locator('.workbench .ac-item').first.click()
    page.wait_for_timeout(300)
    # add a weighted chip through the sheet
    page.locator('.workbench .chips .chip').nth(2).click()
    page.wait_for_timeout(300)
    page.click('.quick-weights >> text=1.2')
    page.screenshot(path=f'{OUT}/04-chip-sheet.png')
    page.click('.sheet-actions >> text=完成')
    page.wait_for_timeout(400)

    # add a character
    page.click('.workbench >> text=添加')
    page.wait_for_timeout(300)
    ci = page.locator('.char-card .chip-input').first
    ci.click(); ci.type('blue hair, red eyes,'); page.wait_for_timeout(300)
    page.keyboard.press('Escape') if False else None

    page.locator('.workbench .scroll').evaluate('e => e.scrollTo(0, 0)')
    page.click('.gen-btn')
    page.wait_for_timeout(500)
    if page.locator('.sheet-actions >> text=生成').count():
        print('cost confirm shown'); page.click('.sheet-actions >> text=生成')
    page.wait_for_selector('.stage-img img', timeout=15000)
    page.wait_for_timeout(1500)
    page.screenshot(path=f'{OUT}/05-generated.png')
    page.locator('.workbench .scroll').evaluate('e => e.scrollTo(0, 900)')
    page.wait_for_timeout(300)
    page.screenshot(path=f'{OUT}/06-params.png')
    page.locator('.workbench .scroll').evaluate('e => e.scrollTo(0, 99999)')
    page.wait_for_timeout(300)
    page.screenshot(path=f'{OUT}/06b-params-bottom.png')

    # random pool
    page.click('.nav-item[data-tab=materials]')
    page.click('.materials .seg >> text=随机池')
    page.click('.materials .topbar .icon-btn')
    page.fill('.sheet input.input', '动作')
    page.fill('.sheet textarea.input', 'sitting\nstanding | 2\njumping')
    page.click('.sheet-actions >> text=保存')
    page.wait_for_timeout(300)
    page.click('.mat-row')
    page.click('.choice >> text=插入 __动作__ 到提示词')
    page.wait_for_timeout(400)
    page.click('.counter .icon-btn >> nth=1')
    page.click('.gen-btn')
    page.wait_for_timeout(300)
    if page.locator('.sheet-actions >> text=生成').count():
        page.click('.sheet-actions >> text=生成')
    page.wait_for_timeout(300)
    page.screenshot(path=f'{OUT}/07-queue.png')
    for _ in range(40):
        if page.evaluate("document.querySelector('.queue-bar.active') === null"):
            break
        page.wait_for_timeout(300)
    page.wait_for_timeout(500)

    # library
    page.click('.nav-item[data-tab=library]')
    page.wait_for_timeout(800)
    page.screenshot(path=f'{OUT}/08-library.png')
    page.locator('.library .tile').first.click()
    page.wait_for_timeout(800)
    page.screenshot(path=f'{OUT}/09-detail.png')
    page.locator('.detail-layer .scroll').evaluate('e => e.scrollTo(0, 99999)')
    page.wait_for_timeout(300)
    page.screenshot(path=f'{OUT}/10-detail-bottom.png')
    # director tool: lineart
    page.click('.detail-actions >> text=修图')
    page.click('.choice >> text=线稿')
    page.wait_for_timeout(300)
    page.click('.sheet-actions >> text=开始')
    page.wait_for_timeout(2500)
    page.screenshot(path=f'{OUT}/11-after-director.png')
    page.keyboard.press('Escape')
    page.wait_for_timeout(400)

    # import a png with metadata (from first generated request)
    with page.expect_file_chooser() as fc:
        page.click('.library .topbar .icon-btn >> nth=1')
    params = dict(requests[0]['body']['parameters'])
    params['prompt'] = '1girl, solo, smile, very aesthetic, masterpiece, no text'
    params['v4_prompt']['caption']['base_caption'] = params['prompt']
    open('/tmp/import.png', 'wb').write(make_png(params, (40, 90, 200)))
    fc.value.set_files('/tmp/import.png')
    page.wait_for_timeout(1500)
    page.screenshot(path=f'{OUT}/12-imported.png')

    # search in chinese
    page.fill('.library input.search', '长发')
    page.wait_for_timeout(600)
    page.screenshot(path=f'{OUT}/13-search.png')

    # dictionary
    page.click('.nav-item[data-tab=dictionary]')
    page.fill('.dictionary input.search', '微笑')
    page.wait_for_timeout(500)
    page.screenshot(path=f'{OUT}/14-dictionary.png')

    # read image into workbench via library detail
    page.click('.nav-item[data-tab=library]')
    page.fill('.library input.search', '')
    page.wait_for_timeout(500)
    page.locator('.library .tile').first.click()
    page.wait_for_timeout(500)
    page.click('.detail-actions >> text=送回工作台')
    page.wait_for_timeout(800)
    page.screenshot(path=f'{OUT}/15-loaded.png')
    draft = page.evaluate("JSON.parse(JSON.stringify((window.__draft = null) || null))")

    # text mode + back closes sheet
    page.click('.nav-item[data-tab=workbench]')
    page.locator('.workbench .pe-tools .icon-btn').first.click()
    page.wait_for_timeout(300)
    page.screenshot(path=f'{OUT}/17-textmode.png')
    page.locator('.workbench .pe-tools .icon-btn').nth(1).click()
    page.wait_for_timeout(300)
    print('sheet open:', page.locator('.sheet-layer').count())
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(400)
    print('sheet after back:', page.locator('.sheet-layer').count())
    page.locator('.workbench .pe-tools .icon-btn').first.click()
    # backup export / import
    page.click('.nav-item[data-tab=settings]')
    if os.environ.get('NATIVE'):
        page.click('button:has-text("导出备份")'); page.click('.sheet-actions >> text=导出'); page.wait_for_timeout(1500)
        print('native calls:', page.evaluate('window.__calls'))
        return
    with page.expect_download() as dl:
        page.click('button:has-text("导出备份")')
        page.click('.sheet-actions >> text=导出')
    path = dl.value.path()
    import shutil; shutil.copy(path, '/tmp/backup.zip')
    print('backup size', os.path.getsize('/tmp/backup.zip'))
    import zipfile as zf
    print('backup entries', zf.ZipFile('/tmp/backup.zip').namelist()[:4], len(zf.ZipFile('/tmp/backup.zip').namelist()))
    # delete 1 image forever then restore
    n_before = page.evaluate("import('/js/store.js').then(s => s.state.images.length)")
    page.evaluate("import('/js/store.js').then(s => s.deleteForever([s.state.images[0].id]))")
    page.wait_for_timeout(300)
    with page.expect_file_chooser() as fc:
        page.click('button:has-text("从备份恢复")')
    fc.value.set_files('/tmp/backup.zip')
    page.wait_for_timeout(1500)
    page.click('.sheet-actions >> text=合并')
    page.wait_for_timeout(2000)
    n_after = page.evaluate("import('/js/store.js').then(s => s.state.images.length)")
    print('images before/after restore', n_before, n_after)

    # light theme
    page.click('.nav-item[data-tab=settings]')
    page.click('.theme-card[data-theme-id="light"]')
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(400)
    page.screenshot(path=f'{OUT}/16-light.png')


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
    ctx.add_init_script(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'dom_guard.js'), encoding='utf8').read())
    page = ctx.new_page()
    page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type in ('error', 'warning') else None)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    if os.environ.get('NATIVE'):
        page.add_init_script('''
window.__store = {}; window.__calls = [];
const realFetch = window.fetch.bind(window);
window.fetch = (u, o) => (typeof u === 'string' && u.startsWith('/__resp/')) ? Promise.resolve(new Response(window.__store[u.slice(8)])) : realFetch(u, o);
window.NativeBridge = {
  http(id, method, url, headers, body, timeout) { window.__calls.push(method + ' ' + url);
    realFetch(url, {method, headers: JSON.parse(headers), body: body || undefined}).then(async r => { window.__store[id] = await r.arrayBuffer(); setTimeout(() => window.__nativeHttp(id, r.status, {contentType: r.headers.get('content-type') || ''}, null), 0); }).catch(e => window.__nativeHttp(id, 0, null, String(e))); },
  release(id) { delete window.__store[id]; }, abort() {}, saveImage(n) { window.__calls.push('save ' + n); return 'ok'; }, share(n) { window.__calls.push('share ' + n); return 'ok'; },
  copyText(t) { window.__calls.push('copy'); }, readClipboard() { return 'from clipboard'; }, openUrl() {}, keepScreenOn(v) { window.__calls.push('awake ' + v); }, setBarColor() {}, version() { return '1.0.0'; },
  fileOpen() { window.__calls.push('fileOpen'); return 'ok'; }, fileWrite() { return 'ok'; }, fileClose() { window.__calls.push('fileClose'); return 'ok'; },
};''')
    page.route('https://image.novelai.net/**', handle)
    page.route('https://api.novelai.net/**', handle)
    try:
      run(page)
    except Exception as ex:
      print('FAIL', ex.__class__.__name__, str(ex)[:300]); page.screenshot(path=f'{OUT}/fail.png')
    problems = page.evaluate('window.__domProblems || []')
    print('DOM PROBLEMS', problems[:8] if problems else 'none')
    browser.close()

print('REQUESTS', len(requests))
for r in requests:
    b = r['body']
    if 'parameters' in b:
        pp = dict(b['parameters'])
        for k in ('image',):
            pp.pop(k, None)
        print(r['url'], b.get('model'), b.get('action'))
        print(json.dumps(pp, ensure_ascii=False)[:1600])
    else:
        print(r['url'], {k: (v if k != 'image' else len(v)) for k, v in b.items()})
print('ERRORS')
for e in errors:
    print(e)
srv.shutdown()
