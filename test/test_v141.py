"""v1.4.1 checks: gallery long press survives Android WebView's own long press (contextmenu / pointer
cancel at ~400 ms), and prompt tags can be long-pressed and dragged into a new order.
Touch input is real CDP touch events; the WebView long press is replayed with the events it sends."""
import json, threading, http.server, socketserver, functools, io, base64, os, sys, time
from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.environ.get('WWW') or os.path.join(HERE, '..', 'www')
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

results = []


def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    print(('PASS ' if cond else 'FAIL ') + name + (f'  [{detail}]' if detail and not cond else ''))


def png(i):
    img = Image.new('RGB', (832, 1216), ((37 * i) % 255, (91 * i) % 255, 160))
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Description', f'1girl, number {i}')
    meta.add_text('Comment', json.dumps({'prompt': f'1girl, number {i}', 'seed': i, 'width': 832, 'height': 1216}))
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=meta)
    return base64.b64encode(buf.getvalue()).decode()


DRAFT = "import('/js/store.js').then(s => JSON.parse(JSON.stringify(s.state.draft)))"


class Touch:
    def __init__(self, page):
        self.cdp = page.context.new_cdp_session(page)

    def ev(self, kind, pts):
        self.cdp.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [{'x': x, 'y': y, 'id': i + 1} for i, (x, y) in enumerate(pts)]})

    def hold(self, x, y, secs=0.6):
        self.ev('touchStart', [(x, y)])
        time.sleep(secs)

    def glide(self, x0, y0, x1, y1, steps=12, pause=0.02):
        for k in range(1, steps + 1):
            self.ev('touchMove', [(x0 + (x1 - x0) * k / steps, y0 + (y1 - y0) * k / steps)])
            time.sleep(pause)

    def up(self):
        self.ev('touchEnd', [])

    def swipe(self, x0, y0, x1, y1, steps=10):
        self.ev('touchStart', [(x0, y0)])
        self.glide(x0, y0, x1, y1, steps, 0.016)
        self.ev('touchEnd', [])

    def tap(self, x, y):
        self.ev('touchStart', [(x, y)])
        time.sleep(0.05)
        self.ev('touchEnd', [])


def center(box):
    return box['x'] + box['width'] / 2, box['y'] + box['height'] / 2


# replays what Android's WebView sends when its own long press kicks in
WEBVIEW_LONG_PRESS = """([sel, idx, menuAt, cancelAt, holdFor]) => new Promise((res) => {
  const el = document.querySelectorAll(sel)[idx];
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const o = { bubbles: true, cancelable: true, composed: true, pointerId: 91, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, button: 0, buttons: 1 };
  el.dispatchEvent(new PointerEvent('pointerdown', o));
  if (menuAt !== null) setTimeout(() => el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y })), menuAt);
  if (cancelAt !== null) setTimeout(() => el.dispatchEvent(new PointerEvent('pointercancel', { ...o, buttons: 0 })), cancelAt);
  setTimeout(res, holdFor);
})"""


def run(page):
    touch = Touch(page)
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.evaluate("""async (list) => { const s = await import('/js/store.js');
      for (const b64 of list) await s.addImage(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), { source: 'import' }); }""", [png(i) for i in range(8)])

    # ================= gallery =================
    page.click('.nav-item[data-tab=library]')
    page.wait_for_selector('.library .tile img[src]')
    page.wait_for_timeout(300)
    tiles = page.locator('.library .tile')
    tile = lambda n: page.locator(f'.library .tile[data-order="{n}"]')  # the masonry keeps tiles column by column
    sel_shown = lambda: page.locator('.library .sel-bar.show').count() == 1
    sel_text = lambda: page.locator('.library .sel-bar').inner_text()

    def leave_selection():
        if sel_shown():
            page.evaluate('window.__onBack()')
            page.wait_for_timeout(150)

    info = page.evaluate("""() => { const i = document.querySelector('.library .tile img');
      return { draggable: i.draggable, drag: getComputedStyle(i).webkitUserDrag, pe: getComputedStyle(i).pointerEvents }; }""")
    check('thumbnails cannot be dragged by the system', info['draggable'] is False and info['drag'] == 'none' and info['pe'] == 'none', str(info))

    # WebView long press: contextmenu + pointer cancel at 400 ms (Android 12+ default)
    page.evaluate(WEBVIEW_LONG_PRESS, ['.library .tile', 0, 400, 405, 700])
    page.wait_for_timeout(150)
    check('WebView-style long press opens the picker', sel_shown() and '已选 1' in sel_text(), sel_text() if sel_shown() else 'no bar')
    check('… and does not open the image', page.locator('.detail-layer').count() == 0)
    leave_selection()

    # the native long press comes first (slow phone setting off, or our timer late): contextmenu at 250 ms
    page.evaluate(WEBVIEW_LONG_PRESS, ['.library .tile', 1, 250, 255, 600])
    page.wait_for_timeout(150)
    check('an early native long press also opens the picker', sel_shown() and '已选 1' in sel_text())
    leave_selection()

    # cancel arrives just before the contextmenu
    page.evaluate(WEBVIEW_LONG_PRESS, ['.library .tile', 2, 290, 270, 600])
    page.wait_for_timeout(150)
    check('pointer cancel right before the contextmenu still counts', sel_shown())
    leave_selection()

    # a cancel without contextmenu is a scroll: nothing happens
    page.evaluate(WEBVIEW_LONG_PRESS, ['.library .tile', 0, None, 120, 700])
    page.wait_for_timeout(150)
    check('a pointer cancel from scrolling does not open the picker', not sel_shown())

    # real touch long press
    x, y = center(tile(0).bounding_box())
    touch.hold(x, y, 0.6)
    touch.up()
    page.wait_for_timeout(250)
    check('touch long press opens the picker with that image', sel_shown() and '已选 1' in sel_text(), sel_text() if sel_shown() else 'no bar')
    check('no detail view after the long press', page.locator('.detail-layer').count() == 0)
    x2, y2 = center(tile(1).bounding_box())
    touch.tap(x2, y2)
    page.wait_for_timeout(200)
    check('tapping another image adds it', '已选 2' in sel_text(), sel_text())
    x3, y3 = center(tile(2).bounding_box())
    check('the third image is on screen', y3 < 740, str(y3))
    touch.hold(x3, y3, 0.6)
    touch.up()
    page.wait_for_timeout(200)
    check('long press while picking adds that image too', '已选 3' in sel_text(), sel_text())
    touch.hold(x3, y3, 0.6)
    touch.up()
    page.wait_for_timeout(200)
    check('… and a second long press takes it out again', '已选 2' in sel_text(), sel_text())
    touch.tap(x2, y2)
    page.wait_for_timeout(200)
    check('tap takes an image out', '已选 1' in sel_text(), sel_text())
    page.screenshot(path=f'{OUT}/141-01-picking.png')
    # delete from the bar (the 1.2.1 problem) still works
    page.locator('.library .sel-bar .icon-btn[title="删除"]').click()
    page.wait_for_timeout(300)
    trashed = page.evaluate("import('/js/store.js').then(s => s.state.images.filter(i => i.trashed).length)")
    check('the picked image can be deleted', trashed == 1 and not sel_shown(), str(trashed))

    # touch long press with a small wobble still counts; a swipe does not
    x, y = center(tile(0).bounding_box())
    touch.ev('touchStart', [(x, y)])
    time.sleep(0.15)
    touch.ev('touchMove', [(x + 4, y + 3)])
    time.sleep(0.45)
    touch.up()
    page.wait_for_timeout(200)
    check('a slightly wobbly long press still counts', sel_shown())
    leave_selection()
    sc0 = page.evaluate("document.querySelector('.library .tile').getBoundingClientRect().top")
    touch.swipe(x, y + 150, x, y - 150, steps=10)
    page.wait_for_timeout(700)
    check('a swipe over the images does not start picking', not sel_shown())
    # a normal tap opens the image
    tile(0).scroll_into_view_if_needed()
    page.wait_for_timeout(300)
    x, y = center(tile(0).bounding_box())
    touch.tap(x, y)
    page.wait_for_timeout(400)
    check('a plain tap still opens the image', page.locator('.detail-layer').count() == 1)
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(300)

    # ================= prompt tags: drag to reorder =================
    page.evaluate("""async () => { const s = await import('/js/store.js');
      await s.saveSettings({ promptMode: 'chips', showTranslation: true });
      s.replaceDraft({ ...s.state.draft, prompt: 'alpha, beta, gamma, delta, epsilon, zeta', negative: 'lowres',
        characters: [{ id: 'cA', name: '红发', prompt: 'red hair, ponytail, smile', negative: '', pos: 'C3', enabled: true }] }); }""")
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(500)
    base = page.locator('.workbench .prompt-editor').first
    chip = lambda name, ed=None: (ed or base).locator('.chip', has=page.locator('.chip-main', has_text=name)).first

    def scroller_top():
        return page.evaluate("""() => { const c = document.querySelector('.workbench .prompt-editor .chip');
          for (let n = c.parentElement; n; n = n.parentElement) { const o = getComputedStyle(n).overflowY;
            if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight + 1) return n.scrollTop; }
          return document.scrollingElement.scrollTop; }""")

    def drag(src, dst_x, dst_y, hold=0.55, steps=14, before_up=None):
        sx, sy = center(src.bounding_box())
        touch.hold(sx, sy, hold)
        # the floating copy sits 22 px above the finger, so aim the finger 22 px below the target
        touch.glide(sx, sy, dst_x, dst_y + 22, steps)
        time.sleep(0.12)
        if before_up:
            before_up()
        touch.up()
        page.wait_for_timeout(120)

    a = chip('alpha')
    dbox = chip('delta').bounding_box()
    top0 = scroller_top()
    seen = {}

    def mid():
        seen['ghost'] = page.locator('.chip-ghost').count()
        seen['ph'] = base.locator('.chip.chip-placeholder').count()
        seen['top'] = scroller_top()
        seen['order'] = base.locator('.chip .chip-main').all_inner_texts()
        page.screenshot(path=f'{OUT}/141-02-dragging.png')

    drag(a, dbox['x'] + dbox['width'] * 0.8, dbox['y'] + dbox['height'] / 2, before_up=mid)
    check('while dragging a floating copy follows the finger', seen.get('ghost') == 1, str(seen))
    check('… and the tag shows where it will land', seen.get('ph') == 1 and seen.get('order', [])[:4] == ['beta', 'gamma', 'delta', 'alpha'], str(seen))
    check('… and the page does not scroll under the finger', seen.get('top') == top0, f"{top0} -> {seen.get('top')}")
    d = page.evaluate(DRAFT)
    check('dropping after "delta" reorders the prompt', d['prompt'] == 'beta, gamma, delta, alpha, epsilon, zeta', d['prompt'])
    check('no editor sheet pops up after the drag', page.locator('.sheet-layer').count() == 0)
    check('nothing left floating', page.locator('.chip-ghost').count() == 0 and page.locator('.chip-placeholder').count() == 0)

    # to the very front
    z = chip('zeta')
    bbox = chip('beta').bounding_box()
    drag(z, bbox['x'] + 4, bbox['y'] + bbox['height'] / 2)
    d = page.evaluate(DRAFT)
    check('dragging the last tag to the front', d['prompt'] == 'zeta, beta, gamma, delta, alpha, epsilon', d['prompt'])

    # weights and random blocks survive a move
    page.evaluate("""async () => { const s = await import('/js/store.js');
      s.replaceDraft({ ...s.state.draft, prompt: '1.2::alpha::, {beta}, [gamma], delta, __pose__' }); }""")
    page.wait_for_timeout(300)
    want = page.evaluate("""async () => { const p = await import('/js/prompt.js');
      const c = p.parseChips('1.2::alpha::, {beta}, [gamma], delta, __pose__'); return p.chipsToString([c[3], c[0], c[1], c[2], c[4]]); }""")
    first = base.locator('.chip').first.bounding_box()
    drag(chip('delta'), first['x'] + 3, first['y'] + first['height'] / 2)
    d = page.evaluate(DRAFT)
    check('weighted tags keep their weights when moved', d['prompt'] == want, f"{d['prompt']} != {want}")

    # tap still opens the tag editor, which mentions dragging -- even right after a drag
    x, y = center(chip('alpha').bounding_box())
    touch.tap(x, y)
    page.wait_for_timeout(300)
    check('a tap still opens the tag editor', page.locator('.sheet-layer').count() == 1)
    check('the editor tells about dragging', '长按 Tag 可以直接拖到想要的位置' in page.locator('.sheet-layer').inner_text())
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(300)

    # back button during a drag puts everything back
    before = page.evaluate(DRAFT)['prompt']
    gbox = chip('[gamma]').bounding_box() if base.locator('.chip-main', has_text='[gamma]').count() else chip('gamma').bounding_box()
    drag(chip('delta'), gbox['x'] + gbox['width'] * 0.8, gbox['y'] + gbox['height'] / 2, before_up=lambda: page.evaluate('window.__onBack()'))
    check('the back button cancels a drag', page.evaluate(DRAFT)['prompt'] == before and page.locator('.chip-ghost').count() == 0)
    check('… and the tags are shown in the old order again', page.locator('.sheet-layer').count() == 0 and base.locator('.chip .chip-main').first.inner_text() == 'delta')

    # a quick swipe over the tags scrolls and moves nothing
    page.evaluate("""async () => { const s = await import('/js/store.js');
      s.replaceDraft({ ...s.state.draft, prompt: Array.from({ length: 140 }, (_, i) => 'tag' + i).join(', ') }); }""")
    page.wait_for_timeout(400)
    before = page.evaluate(DRAFT)['prompt']
    x, y = center(chip('tag30').bounding_box())
    t0 = scroller_top()
    touch.swipe(x, y + 60, x, y - 200, steps=10)
    page.wait_for_timeout(500)
    check('a swipe over the tags scrolls the page', scroller_top() > t0 + 40, f'{t0} -> {scroller_top()}')
    check('… and does not move any tag', page.evaluate(DRAFT)['prompt'] == before and page.locator('.sheet-layer').count() == 0)

    # holding a tag near the bottom edge scrolls the page so it can go far down
    page.evaluate("""() => { const c = document.querySelector('.workbench .prompt-editor .chip');
      for (let n = c.parentElement; n; n = n.parentElement) { const o = getComputedStyle(n).overflowY;
        if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight + 1) { n.scrollTop = 0; return; } }
      document.scrollingElement.scrollTop = 0; }""")
    page.wait_for_timeout(300)
    t0 = scroller_top()
    src = chip('tag0')
    sx, sy = center(src.bounding_box())
    vh = page.viewport_size['height']
    edge = page.evaluate("""() => { const c = document.querySelector('.workbench .prompt-editor .chip');
      for (let n = c.parentElement; n; n = n.parentElement) { const o = getComputedStyle(n).overflowY;
        if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight + 1) return Math.min(innerHeight, n.getBoundingClientRect().bottom); }
      return innerHeight; }""")
    touch.hold(sx, sy, 0.55)
    touch.glide(sx, sy, sx, edge - 20, 14)
    time.sleep(1.4)
    scrolled = scroller_top()
    touch.glide(sx, edge - 20, sx, edge - 160, 6)  # come back up into the list to drop
    time.sleep(0.15)
    touch.up()
    page.wait_for_timeout(300)
    order = page.evaluate(DRAFT)['prompt'].split(', ')
    check('holding near the bottom edge scrolls the page', scrolled > t0 + 150, f'{t0} -> {scrolled}')
    check('… so the tag can be dropped far down the list', order.index('tag0') > 25 and len(order) == 140 and sorted(order) == sorted(before.split(', ')), f"tag0 at {order.index('tag0')}")
    page.screenshot(path=f'{OUT}/141-03-after-autoscroll.png')

    # character boxes work the same way
    page.evaluate("""async () => { const s = await import('/js/store.js'); s.replaceDraft({ ...s.state.draft, prompt: 'alpha, beta' }); }""")
    page.wait_for_timeout(300)
    ched = page.locator('.workbench .prompt-editor', has=page.locator('.pe-title', has_text='红发')).first
    ched.scroll_into_view_if_needed()
    page.wait_for_timeout(200)
    rbox = chip('red hair', ched).bounding_box()
    drag(chip('smile', ched), rbox['x'] + 3, rbox['y'] + rbox['height'] / 2)
    d = page.evaluate(DRAFT)
    check('tags in a character box can be dragged too', d['characters'][0]['prompt'] == 'smile, red hair, ponytail', d['characters'][0]['prompt'])
    check('the main prompt is untouched by that', d['prompt'] == 'alpha, beta', d['prompt'])

    # a mouse can drag as well (desktop / emulator), and clicks work right after
    base.scroll_into_view_if_needed()
    page.wait_for_timeout(200)
    ax, ay = center(chip('alpha').bounding_box())
    bb = chip('beta').bounding_box()
    page.mouse.move(ax, ay)
    page.mouse.down()
    page.wait_for_timeout(550)
    tx, ty = bb['x'] + bb['width'] * 0.85, bb['y'] + bb['height'] / 2 + 22
    for k in range(1, 11):
        page.mouse.move(ax + (tx - ax) * k / 10, ay + (ty - ay) * k / 10)
        page.wait_for_timeout(20)
    page.mouse.up()
    page.wait_for_timeout(250)
    check('mouse drag reorders', page.evaluate(DRAFT)['prompt'] == 'beta, alpha', page.evaluate(DRAFT)['prompt'])
    check('no tag editor opened by the mouse drag', page.locator('.sheet-layer').count() == 0)
    chip('alpha').click()
    page.wait_for_timeout(300)
    check('a click right after still opens the editor', page.locator('.sheet-layer').count() == 1)
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(200)

    # a single tag has nothing to swap with: long press does nothing harmful
    page.evaluate("""async () => { const s = await import('/js/store.js'); s.replaceDraft({ ...s.state.draft, prompt: 'solo' }); }""")
    page.wait_for_timeout(300)
    x, y = center(chip('solo').bounding_box())
    touch.hold(x, y, 0.6)
    touch.glide(x, y, x + 80, y + 40, 6)
    touch.up()
    page.wait_for_timeout(250)
    check('a lone tag stays put', page.evaluate(DRAFT)['prompt'] == 'solo' and page.locator('.chip-ghost').count() == 0)

    problems = page.evaluate('window.__domProblems')
    check('no array or object turned into text', not problems, '; '.join(problems[:5]))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
    ctx.add_init_script(GUARD)
    page = ctx.new_page()
    page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type == 'error' else None)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    sub = json.dumps({'tier': 3, 'active': True, 'trainingStepsLeft': {'fixedTrainingStepsLeft': 5000, 'purchasedTrainingSteps': 0}})
    page.route('https://api.novelai.net/**', lambda r: r.fulfill(status=200, headers={'content-type': 'application/json', 'access-control-allow-origin': '*'}, body=sub))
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
