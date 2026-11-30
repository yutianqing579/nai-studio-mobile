"""v1.1 checks: inpainting (UI + core), hidden alpha-channel metadata, img2img. Uses a mocked NovelAI."""
import json, threading, http.server, socketserver, functools, io, base64, gzip, os, sys, time
from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright

WWW = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'www')
OUT = '/tmp/v11shots'
os.makedirs(OUT, exist_ok=True)
PORT = 8791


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
CORS = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS'}


def nai_png(params, color, text=True):
    img = Image.new('RGB', (params['width'], params['height']), color)
    meta = PngImagePlugin.PngInfo()
    if text:
        meta.add_text('Description', params.get('prompt', ''))
        meta.add_text('Software', 'NovelAI')
        meta.add_text('Source', 'NovelAI Diffusion V4.5 4BDE2A90')
        comment = {k: v for k, v in params.items() if k not in ('image', 'mask')}
        comment['uc'] = params.get('negative_prompt', '')
        meta.add_text('Comment', json.dumps(comment))
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=meta)
    return buf.getvalue()


def stealth_png(width, height, payload):
    """RGBA PNG with no text chunks; metadata hidden in alpha LSBs, column by column."""
    img = Image.new('RGBA', (width, height), (120, 80, 200, 255))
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
    buf = io.BytesIO()
    img.save(buf, 'PNG')
    return buf.getvalue()


def handle(route, request):
    if request.method == 'OPTIONS':
        return route.fulfill(status=204, headers=CORS)
    url = request.url
    if 'subscription' in url:
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/json'},
                             body=json.dumps({'tier': 3, 'active': True, 'trainingStepsLeft': {'fixedTrainingStepsLeft': 5000, 'purchasedTrainingSteps': 0}}))
    body = json.loads(request.post_data or '{}')
    requests.append(body)
    color = (20, 220, 60) if body.get('action') == 'infill' else (200, 60, 60) if body.get('action') == 'img2img' else (60, 90, 200)
    png = nai_png(body['parameters'], color)
    sse = 'event: final\ndata: ' + json.dumps({'event_type': 'final', 'image': base64.b64encode(png).decode()}) + '\n\n'
    time.sleep(0.3)
    return route.fulfill(status=200, headers={**CORS, 'content-type': 'text/event-stream'}, body=sse)


results = []


def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{detail}]' if detail else ''))


def decode(b64):
    return Image.open(io.BytesIO(base64.b64decode(b64)))


IMPORTS = "const store = await import('/js/store.js'); const core = await import('/js/inpaintcore.js'); const nai = await import('/js/nai.js');"


def run(page):
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.evaluate("async () => { const s = await import('/js/store.js'); await s.saveSettings({ token: 'pst-test', confirmCost: false }); await s.refreshSubscription(); }")

    # ---------- 1. generate a base image, then inpaint through the UI ----------
    page.click('.gen-btn')
    page.wait_for_selector('.stage-img img', timeout=15000)
    page.wait_for_timeout(600)
    page.locator('.stage-meta .icon-btn[title="局部重绘"]').click()
    page.wait_for_selector('.inpaint-layer.open')
    page.wait_for_timeout(500)
    check('next disabled before painting', page.locator('.ip-next .btn').is_disabled())
    box = page.locator('.ip-wrap').bounding_box()
    cx, cy = box['x'] + box['width'] * 0.5, box['y'] + box['height'] * 0.3
    page.mouse.move(cx - 40, cy)
    page.mouse.down()
    for i in range(1, 9):
        page.mouse.move(cx - 40 + i * 10, cy + (i % 2) * 6)
    page.mouse.up()
    page.wait_for_timeout(200)
    page.screenshot(path=f'{OUT}/1-painter.png')
    plan = page.locator('.ip-plan').inner_text()
    check('plan says whole image', '整张' in plan, plan)

    # pinch zoom with two fingers must not leave a stroke behind
    BOUNDS = "async () => { const c = await import('/js/inpaintcore.js'); return JSON.stringify(c.maskBounds(document.querySelector('.ip-mask'))); }"
    strokes_before = page.evaluate(BOUNDS)
    cdp = page.context.new_cdp_session(page)
    sx, sy = box['x'] + box['width'] * 0.5, box['y'] + box['height'] * 0.7
    cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': sx - 30, 'y': sy, 'id': 1}]})
    cdp.send('Input.dispatchTouchEvent', {'type': 'touchStart', 'touchPoints': [{'x': sx - 30, 'y': sy, 'id': 1}, {'x': sx + 30, 'y': sy, 'id': 2}]})
    for d in (50, 80, 110):
        cdp.send('Input.dispatchTouchEvent', {'type': 'touchMove', 'touchPoints': [{'x': sx - d, 'y': sy, 'id': 1}, {'x': sx + d, 'y': sy, 'id': 2}]})
    cdp.send('Input.dispatchTouchEvent', {'type': 'touchEnd', 'touchPoints': []})
    page.wait_for_timeout(200)
    tf = page.evaluate("document.querySelector('.ip-wrap').style.transform")
    check('pinch zooms the picture', 'scale(1)' not in tf and 'scale(' in tf, tf)
    after = page.evaluate(BOUNDS)
    a, b = json.loads(strokes_before), json.loads(after)
    check('pinch leaves no stroke', all(abs(a[k] - b[k]) <= 2 for k in a), strokes_before + ' -> ' + after)
    page.screenshot(path=f'{OUT}/2-zoomed.png')

    # undo removes the stroke, then paint again (zoomed in)
    page.locator('.inpaint-layer .detail-top .icon-btn').nth(1).click()
    check('undo disables next', page.locator('.ip-next .btn').is_disabled())
    page.mouse.move(sx - 20, sy - 200)
    page.mouse.down()
    for i in range(1, 6):
        page.mouse.move(sx - 20 + i * 12, sy - 200)
    page.mouse.up()
    page.wait_for_timeout(200)
    bounds = page.evaluate("async () => { const c = await import('/js/inpaintcore.js'); return c.maskBounds(document.querySelector('.ip-mask')); }")
    check('stroke painted after zoom', bounds and bounds['width'] > 5, str(bounds))

    page.click('.ip-next .btn')
    page.wait_for_selector('.sheet-layer.open')
    page.wait_for_timeout(600)
    page.screenshot(path=f'{OUT}/3-prompt-sheet.png')
    cost = page.locator('.ip-cost').inner_text()
    check('opus estimate is free at 1MP', '免费' in cost, cost)
    inp = page.locator('.sheet .chip-input').first
    inp.click()
    inp.type('closed eyes')
    page.keyboard.press('Enter')
    n_before = len(requests)
    page.click('.sheet-actions >> text=开始重绘')
    for _ in range(60):
        if len(requests) > n_before and page.evaluate("import('/js/store.js').then(s => s.state.images[0].source)") == '局部重绘':
            break
        page.wait_for_timeout(250)
    page.wait_for_timeout(500)
    page.screenshot(path=f'{OUT}/4-after-inpaint.png')
    req = requests[-1]
    p = req['parameters']
    check('infill model', req['model'] == 'nai-diffusion-4-5-full-inpainting', req['model'])
    check('infill action', req['action'] == 'infill')
    check('add_original_image false + png format', p.get('add_original_image') is False and p.get('image_format') == 'png')
    check('no img2img block at strength 1', 'img2img' not in p)
    check('prompt edited', 'closed eyes' in p['prompt'], p['prompt'][:80])
    check('no reference fields', not any(k.startswith('reference_') or k.startswith('director_') for k in p))
    im, mk = decode(p['image']), decode(p['mask'])
    check('image and mask match request size', im.size == mk.size == (p['width'], p['height']) == (832, 1216), f'{im.size} {mk.size}')
    mk_l = mk.convert('L')
    flat = list(mk_l.get_flattened_data())
    vals = set(flat)
    white = sum(1 for v in flat if v == 255) / (mk.size[0] * mk.size[1])
    check('mask is pure black/white with 8px cells', vals == {0, 255} and all(mk_l.getpixel((x, y)) == mk_l.getpixel((x - x % 8, y - y % 8)) for x in range(0, 832, 3) for y in range(0, 1216, 5)))
    check('mask covers a small part', 0.001 < white < 0.2, f'{white:.4f}')

    info = page.evaluate("""async () => { const s = await import('/js/store.js'); const r = s.state.images[0]; const b = await s.pngBytes(r.id);
      let bin = ''; for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
      return { rec: { source: r.source, w: r.width, h: r.height, prompt: r.prompt, hasMeta: r.hasMeta, parent: r.parentId, draftPrompt: r.draft && r.draft.prompt, dw: r.draft && r.draft.width }, png: btoa(bin), n: s.state.images.length }; }""")
    rec = info['rec']
    check('result stored as new image', info['n'] == 2 and rec['source'] == '局部重绘' and rec['parent'])
    check('result keeps original size', (rec['w'], rec['h']) == (832, 1216))
    check('result carries the new prompt', rec['hasMeta'] and 'closed eyes' in rec['prompt'] and 'closed eyes' in rec['draftPrompt'])
    out = decode(info['png']).convert('RGB')
    ys, xs = [], []
    for y in range(0, 1216, 8):
        for x in range(0, 832, 8):
            if mk_l.getpixel((x, y)) == 255:
                ys.append(y); xs.append(x)
    mx, my = sum(xs) // len(xs), sum(ys) // len(ys)
    inside = out.getpixel((mx, my))
    far = out.getpixel((40, 1180))
    check('painted area replaced', inside[1] > 200 and inside[0] < 40, str(inside))
    check('far area untouched', far == (60, 90, 200), str(far))
    edge = out.getpixel((mx, min(1215, max(ys) + 60)))
    check('edge is feathered', edge != (60, 90, 200) and edge != (20, 220, 60), str(edge))

    # ---------- 2. core: large image crops around the mask; strength; medium model ----------
    big = nai_png({'width': 1536, 'height': 2048, 'prompt': '1girl, big'}, (90, 90, 90))
    r = page.evaluate("""async (b64) => { %s
      const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const rec = await store.addImage(bytes, { source: 'import' });
      const blob = (await store.blobs(rec.id)).png;
      const source = await createImageBitmap(blob);
      const mask = document.createElement('canvas'); mask.width = 768; mask.height = 1024;
      const ctx = mask.getContext('2d'); ctx.fillStyle = '#f00'; ctx.fillRect(500, 700, 100, 120);
      const d = await store.imageToDraft(rec);
      d.characters = [{ prompt: 'girl', negative: '', pos: 'D4', enabled: true }]; d.aiPositions = false;
      const built = await core.buildInpaint(d, store.helpers, { source, mask, strength: 0.5 });
      const est = core.estimateInpaint(built, store.state.subscription);
      const png = await nai.generate(store.state.settings, built.request);
      const out = await core.compositeInpaint(source, png, built, mask);
      let bin = ''; for (let i = 0; i < out.length; i += 0x8000) bin += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
      const m = structuredClone(d); m.model = 'nai-diffusion-5-full'; m.effort = 'Medium';
      const med = await core.buildInpaint(m, store.helpers, { source, mask, dryRun: true });
      const c5 = structuredClone(d); c5.model = 'nai-diffusion-5-curated'; c5.effort = null;
      const cur = await core.buildInpaint(c5, store.helpers, { source, mask, dryRun: true });
      let empty = ''; try { await core.buildInpaint(d, store.helpers, { source, mask: Object.assign(document.createElement('canvas'), { width: 768, height: 1024 }), dryRun: true }); } catch (e) { empty = e.message; }
      return { rect: built.rect, size: built.size, est, png: btoa(bin), med: med.request.model, medSteps: med.request.parameters.steps, cur: cur.request.model, empty,
               centers: built.request.parameters.v4_prompt.caption.char_captions[0].centers[0] }; }""" % IMPORTS, base64.b64encode(big).decode())
    rect, size = r['rect'], r['size']
    check('large image: region is a crop around the mask', rect['width'] < 1536 and rect['height'] < 2048 and rect['x'] <= 1000 and rect['x'] + rect['width'] >= 1200 and rect['y'] <= 1400 and rect['y'] + rect['height'] >= 1640, str(rect))
    check('large image: request within 1MP, multiples of 64', size['width'] * size['height'] <= 1048576 and size['width'] % 64 == 0 and size['height'] % 64 == 0, str(size))
    q = requests[-1]['parameters']
    check('strength 0.5 sends img2img block', q.get('img2img') == {'strength': 0.5, 'color_correct': True}, str(q.get('img2img')))
    check('request image is the crop size', decode(q['image']).size == (size['width'], size['height']))
    check('character center moved into the crop', 0 <= r['centers']['x'] <= 1 and abs(r['centers']['x'] - (0.7 * 1536 - rect['x']) / rect['width']) < 0.01, str(r['centers']))
    check('estimate known', isinstance(r['est']['anlas'], int), str(r['est']))
    o = decode(r['png']).convert('RGB')
    check('large: size kept', o.size == (1536, 2048))
    check('large: inside replaced', o.getpixel((1100, 1520))[1] > 200, str(o.getpixel((1100, 1520))))
    check('large: outside crop untouched', o.getpixel((100, 100)) == (90, 90, 90) and o.getpixel((rect['x'] + 5, rect['y'] + 5)) == (90, 90, 90))
    check('V5 Medium uses medium inpainting model at 14 steps', r['med'] == 'nai-diffusion-5-full-medium-inpainting' and r['medSteps'] == 14, r['med'])
    check('V5 Curated maps to 4.5 curated inpainting', r['cur'] == 'nai-diffusion-4-5-curated-inpainting', r['cur'])
    check('empty mask is refused', '涂' in r['empty'], r['empty'])

    # ---------- 3. metadata hidden in the alpha channel ----------
    comment = {'prompt': '1girl, silver hair, very aesthetic, masterpiece, no text', 'steps': 23, 'scale': 5, 'seed': 4242, 'sampler': 'k_euler', 'width': 512, 'height': 768, 'tag_hint_qt': 1,
               'uc': 'lowres', 'v4_prompt': {'caption': {'base_caption': '1girl, silver hair, very aesthetic, masterpiece, no text', 'char_captions': [{'char_caption': 'girl, red eyes', 'centers': [{'x': 0.5, 'y': 0.5}]}]}, 'use_coords': False},
               'v4_negative_prompt': {'caption': {'base_caption': 'lowres', 'char_captions': []}}}
    hidden = stealth_png(512, 768, {'Description': comment['prompt'], 'Software': 'NovelAI', 'Source': 'NovelAI Diffusion V4.5 4BDE2A90', 'Comment': json.dumps(comment)})
    open('/tmp/stealth.png', 'wb').write(hidden)
    plain = io.BytesIO(); Image.new('RGBA', (300, 300), (1, 2, 3, 255)).save(plain, 'PNG')
    open('/tmp/plain.png', 'wb').write(plain.getvalue())
    page.click('.nav-item[data-tab=workbench]')
    with page.expect_file_chooser() as fc:
        page.click('.workbench .topbar .icon-btn[title="读图"]')
    fc.value.set_files('/tmp/stealth.png')
    page.wait_for_selector('.choice >> text=载入并存进图库')
    page.screenshot(path=f'{OUT}/5-stealth-read.png')
    page.click('.choice >> text=载入并存进图库')
    page.wait_for_timeout(800)
    st = page.evaluate("import('/js/store.js').then(s => ({ p: s.state.draft.prompt, seed: s.state.draft.seed, chars: s.state.draft.characters.map(c => c.prompt), sampler: s.state.draft.sampler, rec: s.state.images[0].prompt, meta: s.state.images[0].hasMeta }))")
    check('hidden metadata: prompt loaded without quality suffix', st['p'] == '1girl, silver hair', st['p'])
    check('hidden metadata: character, seed, sampler', st['chars'] == ['girl, red eyes'] and st['seed'] == 4242 and st['sampler'] == 'k_euler', str(st))
    check('hidden metadata: library record has prompt', st['meta'] and 'silver hair' in st['rec'])
    with page.expect_file_chooser() as fc:
        page.click('.workbench .topbar .icon-btn[title="读图"]')
    fc.value.set_files('/tmp/plain.png')
    page.wait_for_timeout(800)
    check('image without metadata is reported', '没有 NovelAI 生成信息' in page.locator('#toast').inner_text(), page.locator('#toast').inner_text())

    # ---------- 4. img2img ----------
    n = len(requests)
    page.evaluate("""async () => { %s
      const rec = store.state.images.find(i => i.width === 832);
      const ref = await store.storeReference((await store.blobs(rec.id)).png);
      store.replaceDraft({ ...store.state.draft, model: 'nai-diffusion-4-5-full', width: 1024, height: 1024, characters: [], base: { key: ref.key, strength: 0.6, noise: 0.1 }, seed: 777, seedLocked: true });
    }""" % IMPORTS)
    page.wait_for_timeout(400)
    page.locator('.workbench .scroll').evaluate('e => e.scrollTo(0, 700)')
    page.screenshot(path=f'{OUT}/6-img2img-draft.png')
    est = page.locator('.estimate').inner_text()
    page.click('.gen-btn')
    for _ in range(40):
        if len(requests) > n and page.evaluate("import('/js/store.js').then(s => s.queueSummary().active)") == 0:
            break
        page.wait_for_timeout(250)
    q = requests[-1]
    p = q['parameters']
    check('img2img action + model', q['action'] == 'img2img' and q['model'] == 'nai-diffusion-4-5-full', q['action'])
    check('img2img strength/noise/seed fields', p['strength'] == 0.6 and p['noise'] == 0.1 and p['seed'] == 777 and p['extra_noise_seed'] == 776 and p['color_correct'] is False)
    check('img2img base image resized to request size', decode(p['image']).size == (1024, 1024) == (p['width'], p['height']))
    check('img2img result stored', page.evaluate("import('/js/store.js').then(s => s.state.images[0].source)") == 'generate')
    print('img2img estimate text:', est.replace('\n', ' / '))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
    ctx.add_init_script(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'dom_guard.js'), encoding='utf8').read())
    page = ctx.new_page()
    page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type == 'error' else None)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.route('https://image.novelai.net/**', handle)
    page.route('https://api.novelai.net/**', handle)
    try:
        run(page)
    except Exception as ex:
        print('CRASH', ex.__class__.__name__, str(ex)[:500])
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
