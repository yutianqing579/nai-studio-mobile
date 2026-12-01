"""v1.4 checks: V5 Precise Reference (request, sizing, pricing, model switches) and storage upkeep
(compression with kept generation info, trash expiry, unused data cleanup, backups)."""
import json, threading, http.server, socketserver, functools, io, base64, os, sys, time, math, random, zipfile
from PIL import Image, ImageDraw, ImageFilter, PngImagePlugin
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8799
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

CORS = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS'}
requests = []
results = []


def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{detail}]' if detail and not cond else ''))


def art(w, h, seed):
    """An NAI-like picture: smooth shading, shapes and a little grain."""
    random.seed(seed)
    img = Image.new('RGB', (w, h))
    px = img.load()
    for y in range(0, h, 2):
        for x in range(0, w, 2):
            c = (int(120 + 100 * x / w), int(80 + 120 * y / h), int(160 + 60 * ((x + y + seed) % 97) / 97))
            px[x, y] = c
            if x + 1 < w: px[x + 1, y] = c
            if y + 1 < h: px[x, y + 1] = c
            if x + 1 < w and y + 1 < h: px[x + 1, y + 1] = c
    d = ImageDraw.Draw(img)
    for _ in range(200):
        x0, y0, r = random.randrange(w), random.randrange(h), random.randrange(5, 80)
        d.ellipse([x0, y0, x0 + r, y0 + r * 1.3], fill=(random.randrange(256), random.randrange(256), random.randrange(256)))
    img = img.filter(ImageFilter.GaussianBlur(1.2))
    return Image.blend(img, Image.effect_noise((w, h), 18).convert('RGB'), 0.12)


def nai_png(i, w=832, h=1216, text=True):
    comment = {'prompt': f'1girl, solo, number {i}, very aesthetic, masterpiece, no text', 'steps': 23, 'scale': 5, 'seed': 1000 + i,
               'sampler': 'k_euler_ancestral', 'width': w, 'height': h, 'uc': 'lowres', 'tag_hint_qt': 1,
               'v4_prompt': {'caption': {'base_caption': f'1girl, solo, number {i}, very aesthetic, masterpiece, no text', 'char_captions': []}, 'use_coords': False}}
    meta = PngImagePlugin.PngInfo()
    if text:
        meta.add_text('Title', 'NovelAI generated image')
        meta.add_text('Description', comment['prompt'])
        meta.add_text('Software', 'NovelAI')
        meta.add_text('Source', 'NovelAI Diffusion V4.5 4BDE2A90')
        meta.add_text('Comment', json.dumps(comment))
    buf = io.BytesIO()
    art(w, h, i).save(buf, 'PNG', pnginfo=meta)
    return buf.getvalue(), comment


def stealth_png(i, w=512, h=768):
    img = art(w, h, 50 + i).convert('RGBA')
    comment = {'prompt': f'hidden girl {i}', 'seed': 7, 'width': w, 'height': h}
    payload = {'Description': comment['prompt'], 'Software': 'NovelAI', 'Comment': json.dumps(comment)}
    import gzip
    data = gzip.compress(json.dumps(payload).encode())
    stream = b'stealth_pngcomp' + (len(data) * 8).to_bytes(4, 'big') + data
    px = img.load()
    k = 0
    for byte in stream:
        for bit in range(7, -1, -1):
            x, y = divmod(k, h)
            r, g, b, a = px[x, y]
            px[x, y] = (r, g, b, (a & 0xFE) | ((byte >> bit) & 1))
            k += 1
    buf = io.BytesIO()
    img.save(buf, 'PNG')
    return buf.getvalue()


def handle(route, request):
    if request.method == 'OPTIONS':
        return route.fulfill(status=204, headers=CORS)
    if 'subscription' in request.url:
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/json'},
                             body=json.dumps({'tier': 3, 'active': True, 'trainingStepsLeft': {'fixedTrainingStepsLeft': 5000, 'purchasedTrainingSteps': 0}}))
    body = json.loads(request.post_data or '{}')
    requests.append({'url': request.url, 'body': body})
    if request.url.endswith('/ai/upscale'):
        src = Image.open(io.BytesIO(base64.b64decode(body['image'])))
        buf = io.BytesIO()
        src.resize((src.width * 2, src.height * 2)).save(buf, 'PNG')
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'image/png'}, body=buf.getvalue())
    p = body['parameters']
    buf = io.BytesIO()
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Comment', json.dumps({k: v for k, v in p.items() if not k.startswith('director_reference_images') and k != 'image'}))
    Image.new('RGB', (p['width'], p['height']), (80, 120, 200)).save(buf, 'PNG', pnginfo=meta)
    sse = 'event: final\ndata: ' + json.dumps({'event_type': 'final', 'image': base64.b64encode(buf.getvalue()).decode()}) + '\n\n'
    return route.fulfill(status=200, headers={**CORS, 'content-type': 'text/event-stream'}, body=sse)


def decode(b64):
    return Image.open(io.BytesIO(base64.b64decode(b64)))


# expected V5 bucket (same table as NovelAI Prompt Studio)
PW = [256] * 13 + [320] * 9 + [384] * 6 + [448] * 4 + [512] * 4 + [576] * 3 + [640] * 2 + [704] * 2 + [768] * 2 + [832, 896, 960]
PB = [(w, 4096 - i * 64) for i, w in enumerate(PW)]
BUCKETS = PB + [(1024, 1024)] + [(h, w) for w, h in reversed(PB)]


def bucket(w, h):
    r = math.log(w / h)
    return min(BUCKETS, key=lambda b: abs(r - math.log(b[0] / b[1])))


DRAFT = "import('/js/store.js').then(s => JSON.parse(JSON.stringify(s.state.draft)))"


def last_gen():
    return [r for r in requests if r['url'].endswith('generate-image-stream')][-1]['body']


def generate(page):
    n = len(requests)
    page.click('.gen-btn')
    for _ in range(60):
        if len(requests) > n and page.evaluate("import('/js/store.js').then(s => s.queueSummary().active)") == 0:
            break
        page.wait_for_timeout(200)
    page.wait_for_timeout(300)
    return len(requests) > n


def run(page):
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.evaluate("""async () => { const s = await import('/js/store.js'); await s.saveSettings({ token: 'pst-test', confirmCost: false }); await s.refreshSubscription(); }""")
    ref_png, _ = nai_png(900, 600, 900)
    ref_png2, _ = nai_png(901, 640, 640)
    page.evaluate("""async ([a, b]) => { const s = await import('/js/store.js');
      for (const x of [a, b]) await s.addImage(Uint8Array.from(atob(x), c => c.charCodeAt(0)), { source: 'import', name: 'ref' }); }""",
                  [base64.b64encode(ref_png).decode(), base64.b64encode(ref_png2).decode()])

    # ================= V5 precise reference =================
    page.evaluate("import('/js/store.js').then(s => s.replaceDraft({ ...s.state.draft, model: 'nai-diffusion-5-full', effort: 'Medium', prompt: '1girl', characters: [] }))")
    page.wait_for_timeout(400)
    page.locator('.workbench .scroll').evaluate('e => e.scrollTo(0, 99999)')
    card = page.locator('.workbench .card', has=page.locator('.card-title', has_text='参考图'))
    card.scroll_into_view_if_needed()
    check('V5: Vibe button off, precise button on', card.locator('.ref-adders button:has-text("Vibe")').is_disabled() and not card.locator('.ref-adders button:has-text("精确参考")').is_disabled())
    check('V5 help text explains', 'Vibe 目前只在 V4.5' in card.inner_text())
    for _ in range(2):
        card.locator('.ref-adders button:has-text("精确参考")').click()
        page.click('.choice >> text=从图库选')
        page.wait_for_selector('.pick-grid .tile img[src]')
        page.locator('.pick-grid .tile').nth(0 if _ == 0 else 1).click()
        page.wait_for_timeout(500)
    d = page.evaluate(DRAFT)
    check('adding a precise reference moves Medium to High', d['effort'] == 'High' and len(d['precise']) == 2, str(d['effort']))
    rows = page.locator('.workbench .ref-row')
    rows.nth(0).locator('.ref-text').click()
    page.wait_for_selector('.sheet .seg')
    kinds = page.locator('.sheet .seg button').all_inner_texts()
    check('V5 reference kinds include 服装', kinds == ['角色', '画风', '角色和画风', '服装'], str(kinds))
    check('V5 shows 保持原服装 and no 保真', page.locator('.sheet .field-row:has-text("保持原服装")').count() == 1 and page.locator('.sheet label:text-is("保真")').count() == 0)
    page.locator('.sheet .seg button', has_text='角色').first.click()
    page.locator('.sheet .field-row:has-text("保持原服装") .toggle').click()
    page.locator('.sheet .field-row:has(label:text-is("强度")) button.slider-value').click()
    page.fill('.sheet-layer:last-child input.input', '3.5')
    page.click('.sheet-layer:last-child .sheet-actions >> text=确定')
    page.wait_for_timeout(200)
    page.screenshot(path=f'{OUT}/50-precise-v5.png')
    page.click('.sheet-actions >> text=完成')
    page.wait_for_timeout(300)
    rows.nth(1).locator('.ref-text').click()
    page.locator('.sheet .seg button', has_text='服装').click()
    page.click('.sheet-actions >> text=完成')
    page.wait_for_timeout(300)
    check('row text shows kind and strength', '角色 · 保持原服装 · 强度 3.5' in rows.nth(0).inner_text(), rows.nth(0).inner_text())
    est = page.locator('.estimate').inner_text()
    check('estimate: Opus base free, precise charged', '10 Anlas' in est and '精确参考每张 10' in est, est.replace('\n', ' / '))
    page.click('.model-pill')
    med = page.locator('.choice', has_text='V5 Full · Medium')
    check('Medium is offered but disabled while precise references exist', med.is_disabled() and '不能用' in med.inner_text())
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(300)
    check('generated', generate(page))
    p = last_gen()['parameters']
    m = last_gen()['model']
    check('request goes to V5 Full High', m == 'nai-diffusion-5-full', m)
    check('wire kinds: character + keep outfit, costume', [x['caption']['base_caption'] for x in p['director_reference_descriptions']] == ['character_mainoutfit', 'costume'], str(p.get('director_reference_descriptions')))
    check('strengths 3.5 and 1, no fidelity on V5', p['director_reference_strength_values'] == [3.5, 1] and p['director_reference_secondary_strength_values'] == [0, 0], str(p['director_reference_strength_values']))
    dims = [decode(x).size for x in p['director_reference_images']]
    check('V5 reference images use the ratio buckets', sorted(dims) == sorted([bucket(600, 900), bucket(640, 640)]) and bucket(600, 900) == (832, 1216), f'{dims} vs {[bucket(600, 900), bucket(640, 640)]}')
    check('no vibe fields sent', not any(k.startswith('reference_') for k in p))

    # character&style with keep off → anyoutfit
    page.evaluate("import('/js/store.js').then(s => { const d = s.state.draft; d.precise[0].type = 'character&style'; d.precise[0].keepOutfit = false; s.setDraft({}); })")
    page.wait_for_timeout(200)
    generate(page)
    check('character&style without outfit → character&style_anyoutfit', last_gen()['parameters']['director_reference_descriptions'][0]['caption']['base_caption'] == 'character&style_anyoutfit')

    # V5 inpaint drops references
    page.evaluate("""async () => { const s = await import('/js/store.js'); const core = await import('/js/inpaintcore.js'); const nai = await import('/js/nai.js');
      const rec = s.state.images.find(i => i.width === 832) || s.state.images[0]; const blob = (await s.blobs(rec.id)).png; const source = await createImageBitmap(blob);
      const mask = document.createElement('canvas'); mask.width = source.width; mask.height = source.height; mask.getContext('2d').fillRect(10, 10, 80, 80);
      const b = await core.buildInpaint(s.state.draft, s.helpers, { source, mask }); window.__inp = b.request; }""")
    inp = page.evaluate('window.__inp')
    check('V5 inpainting sends no precise references', not any(k.startswith('director_reference') for k in inp['parameters']), inp['model'])

    # switch to V4.5: costume dropped (with confirmation), strength clamped, fidelity used
    page.click('.model-pill')
    page.click('.choice >> text=V4.5 Full')
    page.wait_for_selector('.sheet-actions >> text=切换')
    check('switch warns about the outfit reference', '服装参考' in page.locator('.dialog-text').inner_text(), page.locator('.dialog-text').inner_text())
    page.click('.sheet-actions >> text=切换')
    page.wait_for_timeout(400)
    d = page.evaluate(DRAFT)
    check('V4.5: costume removed, strength clamped to 1', len(d['precise']) == 1 and d['precise'][0]['strength'] == 1, str(d['precise']))
    page.locator('.workbench .ref-row').nth(0).locator('.ref-text').click()
    check('V4.5 sheet: no 服装, has 保真', '服装' not in page.locator('.sheet .seg').inner_text() and page.locator('.sheet label:text-is("保真")').count() == 1)
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(300)
    generate(page)
    p = last_gen()['parameters']
    check('V4.5 request: plain character&style, letterboxed size, fidelity 1 → secondary 0', p['director_reference_descriptions'][0]['caption']['base_caption'] == 'character&style' and decode(p['director_reference_images'][0]).size in ((1024, 1536), (1536, 1024), (1472, 1472)) and p['director_reference_secondary_strength_values'] == [0])
    page.evaluate("import('/js/store.js').then(s => s.replaceDraft({ ...s.state.draft, precise: [], model: 'nai-diffusion-4-5-full' }))")
    page.wait_for_timeout(300)

    # ================= storage =================
    stored = []
    for i in range(6):
        b, c = nai_png(i)
        stored.append((b, c))
    hid = stealth_png(1)
    page.evaluate("""async (list) => { const s = await import('/js/store.js'); const db = await import('/js/db.js');
      const old = Date.now() - 40 * 86400000;
      for (let i = 0; i < list.length; i++) {
        const r = await s.addImage(Uint8Array.from(atob(list[i]), c => c.charCodeAt(0)), { source: 'import', name: 'old' + i });
        if (i < 5) { r.createdAt = old + i; await db.put('images', r); }
      }
      const fav = s.state.images.find(x => x.name === 'old1'); await s.updateImages([fav.id], { favorite: true });
    }""", [base64.b64encode(b).decode() for b, _ in stored[:5]] + [base64.b64encode(hid).decode(), base64.b64encode(stored[5][0]).decode()])
    # mark the hidden-info one old too
    page.evaluate("""async () => { const s = await import('/js/store.js'); const db = await import('/js/db.js');
      const r = s.state.images.find(x => x.name === 'old5'); r.createdAt = Date.now() - 41 * 86400000; await db.put('images', r); }""")

    # trash: one expired, one recent, one from before this version (no timestamp)
    page.evaluate("""async (b64) => { const s = await import('/js/store.js'); const db = await import('/js/db.js');
      const mk = async (n) => s.addImage(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), { source: 'import', name: n });
      const a = await mk('trash-old'), b = await mk('trash-new'), c = await mk('trash-legacy');
      await s.updateImages([a.id, b.id, c.id], { trashed: true });
      a.trashedAt = Date.now() - 31 * 86400000; delete c.trashedAt; await db.putMany('images', [a, c]); }""", base64.b64encode(nai_png(77, 256, 256)[0]).decode())

    # references: dedupe, orphan, and one kept alive by an image
    refinfo = page.evaluate("""async (b64) => { const s = await import('/js/store.js'); const db = await import('/js/db.js');
      const blob = new Blob([Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type: 'image/png' });
      const a = await s.storeReference(blob); const b = await s.storeReference(blob);
      const orphan = await s.storeReference(await new Promise(r => { const cv = document.createElement('canvas'); cv.width = 200; cv.height = 300; const g = cv.getContext('2d'); g.fillStyle = '#c33'; g.fillRect(0, 0, 200, 300); cv.toBlob(r, 'image/png'); }));
      const c = await s.storeReference(await new Promise(r => { const cv = document.createElement('canvas'); cv.width = 300; cv.height = 200; cv.getContext('2d').fillRect(0,0,50,50); cv.toBlob(r, 'image/png'); }));
      const keep = s.state.images.find(x => x.name === 'old2'); keep.draft = { ...JSON.parse(JSON.stringify(s.state.draft)), vibes: [{ key: c.key, strength: 0.6, info: 1 }] }; await db.put('images', keep);
      await db.put('vibes', { id: orphan.key + '|nai-diffusion-4-5-full|1', encoding: 'AAAA'.repeat(1000) });
      await db.put('vibes', { id: c.key + '|nai-diffusion-4-5-full|1', encoding: 'BBBB' });
      return { same: a.key === b.key, a: a.key, c: c.key, orphan: orphan.key }; }""", base64.b64encode(ref_png).decode())
    check('the same reference picture is stored once', refinfo['same'])

    page.click('.nav-item[data-tab=settings]')
    page.wait_for_selector('.storage-usage .su-row')
    page.wait_for_timeout(500)
    page.locator('.storage-usage').scroll_into_view_if_needed()
    page.screenshot(path=f'{OUT}/51-storage-before.png')
    before = page.evaluate("import('/js/storage.js').then(m => m.usage())")
    check('usage counts originals', before['original']['count'] >= 9 and before['compressed']['count'] == 0, str(before['original']))
    page.click('button:has-text("立即整理")')
    for _ in range(80):
        if '释放' in page.locator('#toast').inner_text() or '干净' in page.locator('#toast').inner_text():
            break
        page.wait_for_timeout(250)
    toast_text = page.locator('#toast').inner_text()
    print('tidy toast:', toast_text)
    imgs = {r['name']: r for r in page.evaluate("import('/js/store.js').then(s => s.state.images.map(i => ({ name: i.name, stored: i.stored || 'png', size: i.size, orig: i.originalSize || 0, trashed: !!i.trashed, at: i.trashedAt || 0, id: i.id })))")}
    for n in ['old0', 'old2', 'old3', 'old4', 'old5']:
        r = imgs[n]
        check(f'{n} compressed', r['stored'] == 'webp' and r['size'] < r['orig'] * 0.3, f"{r['size']} / {r['orig']}")
    check('favorite kept as original', imgs['old1']['stored'] == 'png')
    check('recent image kept as original', imgs['old6']['stored'] == 'png')
    check('expired trash deleted, recent kept, legacy stamped', 'trash-old' not in imgs and imgs['trash-new']['trashed'] and imgs['trash-legacy']['at'] > 0)
    saved_ratio = sum(imgs[n]['size'] for n in ['old0', 'old2', 'old3', 'old4']) / sum(imgs[n]['orig'] for n in ['old0', 'old2', 'old3', 'old4'])
    print(f'compressed to {saved_ratio:.1%} of the PNG size')
    blobkeys = page.evaluate("import('/js/db.js').then(d => d.keys('blobs'))")
    vibes = page.evaluate("import('/js/db.js').then(d => d.keys('vibes'))")
    check('unused reference removed; ones used by images kept', refinfo['orphan'] not in blobkeys and refinfo['c'] in blobkeys and refinfo['a'] in blobkeys, str([k for k in blobkeys if str(k).startswith('ref_')]))
    check('unused Vibe cache removed, used one kept', refinfo['orphan'] + '|nai-diffusion-4-5-full|1' not in vibes and refinfo['c'] + '|nai-diffusion-4-5-full|1' in vibes, str(vibes))
    page.wait_for_timeout(400)
    page.locator('.storage-usage').scroll_into_view_if_needed()
    page.screenshot(path=f'{OUT}/52-storage-after.png')

    # the generation info survives compression
    back = page.evaluate("""async () => { const s = await import('/js/store.js'); const png = await import('/js/png.js');
      const out = {};
      for (const n of ['old0', 'old5']) { const r = s.state.images.find(x => x.name === n); const b = await s.pngBytes(r.id);
        const info = png.readPng(b); const blob = (await s.blobs(r.id)).png;
        out[n] = { isPng: png.isPng(b), type: blob.type, comment: info.comment, desc: info.text.Description, w: info.width, h: info.height, draft: await s.imageToDraft(r) }; }
      return out; }""")
    o0 = back['old0']
    check('stored as WebP', o0['type'] == 'image/webp')
    check('handed out as PNG with the original NovelAI info', o0['isPng'] and o0['comment'] == stored[0][1] and o0['desc'] == stored[0][1]['prompt'] and (o0['w'], o0['h']) == (832, 1216))
    check('send-to-workbench still works from a compressed image', o0['draft'] and o0['draft']['prompt'] == '1girl, solo, number 0' and o0['draft']['seed'] == 1000, str(o0['draft'] and o0['draft']['prompt']))
    o5 = back['old5']
    check('info that was hidden in the alpha channel is kept as text', o5['isPng'] and o5['desc'] == 'hidden girl 1' and o5['draft'] and o5['draft']['prompt'] == 'hidden girl 1', str(o5['desc']))

    # detail line, saving and upscaling a compressed picture
    page.click('.nav-item[data-tab=library]')
    page.evaluate(f"import('/js/library.js').then(m => m.openDetail('{imgs['old0']['id']}'))")
    page.wait_for_selector('.detail-layer.open')
    page.wait_for_timeout(400)
    page.locator('.detail-layer .scroll').evaluate('e => e.scrollTo(0, 99999)')
    check('detail shows it is compressed', '已压缩' in page.locator('.detail-layer .kv').inner_text())
    with page.expect_download() as dl:
        page.click('.detail-actions >> text=存到相册')
    raw = open(dl.value.path(), 'rb').read()
    im = Image.open(io.BytesIO(raw))
    check('saved file is a PNG carrying the info', im.format == 'PNG' and json.loads(im.info['Comment']) == stored[0][1])
    page.click('.detail-actions >> text=修图')
    page.click('.choice >> text="放大"')
    page.click('.sheet-actions >> text=放大')
    for _ in range(40):
        if any(r['url'].endswith('/ai/upscale') for r in requests):
            break
        page.wait_for_timeout(200)
    up = [r for r in requests if r['url'].endswith('/ai/upscale')][-1]['body']
    check('upscale receives PNG bytes', base64.b64decode(up['image'])[:8] == b'\x89PNG\r\n\x1a\n')
    page.wait_for_timeout(800)
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(300)

    # backup round trip of a compressed image
    page.click('.nav-item[data-tab=settings]')
    with page.expect_download() as dl:
        page.click('button:has-text("导出备份")')
        page.click('.sheet-actions >> text=导出')
    z = zipfile.ZipFile(io.BytesIO(open(dl.value.path(), 'rb').read()))
    rid = imgs['old0']['id']
    exported = z.read(f'images/{rid}.png')
    check('backup holds a PNG with info for compressed images', exported[:8] == b'\x89PNG\r\n\x1a\n' and json.loads(Image.open(io.BytesIO(exported)).info['Comment']) == stored[0][1])
    open('/tmp/b14.zip', 'wb').write(open(dl.value.path(), 'rb').read())
    page.evaluate(f"import('/js/store.js').then(s => s.deleteForever(['{rid}']))")
    page.wait_for_timeout(300)
    with page.expect_file_chooser() as fc:
        page.click('button:has-text("从备份恢复")')
    fc.value.set_files('/tmp/b14.zip')
    page.wait_for_selector('.sheet-actions >> text=合并')
    page.click('.sheet-actions >> text=合并')
    page.wait_for_timeout(2000)
    r = page.evaluate(f"import('/js/store.js').then(async s => {{ const r = s.state.images.find(i => i.id === '{rid}'); const b = await s.blobs(r.id); return {{ stored: r.stored || 'png', type: b.png.type, size: r.size, blob: b.png.size }}; }})")
    check('restored as a full PNG again', r['stored'] == 'png' and r['type'] == 'image/png' and r['size'] == r['blob'], str(r))

    # compress everything (favorites still kept)
    page.click('button:has-text("压缩全部原图")')
    page.wait_for_selector('.sheet-actions >> text=压缩')
    check('compress-all asks first with an estimate', '预计能省下' in page.locator('.dialog-text').inner_text())
    page.click('.sheet-actions >> text=压缩')
    for _ in range(80):
        if '释放' in page.locator('#toast').inner_text():
            break
        page.wait_for_timeout(250)
    left = page.evaluate("import('/js/store.js').then(s => s.state.images.filter(i => !i.trashed && i.stored !== 'webp' && !i.noCompress).map(i => i.name))")
    check('only the favorite is left uncompressed', left == ['old1'], str(left))

    # the background tidy-up runs by itself after start-up
    page.evaluate("""async (b64) => { const s = await import('/js/store.js'); const db = await import('/js/db.js');
      await s.saveSettings({ storeKeepFavorites: true });
      const r = await s.addImage(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), { source: 'import', name: 'bg-old' });
      r.createdAt = Date.now() - 35 * 86400000; await db.put('images', r); }""", base64.b64encode(nai_png(88)[0]).decode())
    page.reload()
    page.wait_for_selector('.bottom-nav')
    page.wait_for_timeout(12000)
    st = page.evaluate("import('/js/store.js').then(s => s.state.images.find(i => i.name === 'bg-old').stored)")
    check('old images get compressed in the background after start-up', st == 'webp', str(st))

    problems = page.evaluate('window.__domProblems')
    check('no array or object turned into text', not problems, '; '.join(problems[:5]))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN', accept_downloads=True)
    ctx.add_init_script(GUARD)
    page = ctx.new_page()
    page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type == 'error' else None)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.route('https://image.novelai.net/**', handle)
    page.route('https://api.novelai.net/**', handle)
    try:
        run(page)
    except Exception as ex:
        print('CRASH', ex.__class__.__name__, str(ex)[:700])
        page.screenshot(path=f'{OUT}/fail.png')
        results.append(('crash', False))
    browser.close()
srv.shutdown()
print('ERRORS', errors)
failed = [n for n, ok in results if not ok]
print(f'{len(results) - len(failed)}/{len(results)} passed', 'FAILED: ' + ', '.join(failed) if failed else '')
sys.exit(1 if failed or errors else 0)
