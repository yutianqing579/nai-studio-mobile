"""v1.5.0 checks: picking several prompt tags (long press and let go, or the ⋮ menu), then moving,
copying or deleting them together, and dragging a picked group. Touch input is real CDP touch events."""
import json, threading, http.server, socketserver, functools, io, base64, os, sys, time
from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.environ.get('WWW') or os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8801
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



def icons_defined():
    import re, glob
    css = open(os.path.join(WWW, 'css', 'icons.css'), encoding='utf8').read()
    have = set(re.findall(r'\.(ri-[a-z0-9-]+):before', css))
    used = set()
    for f in glob.glob(os.path.join(WWW, 'js', '*.js')) + [os.path.join(WWW, 'index.html')]:
        used |= set(re.findall(r'ri-[a-z0-9]+(?:-[a-z0-9]+)*', open(f, encoding='utf8').read()))
    return sorted(used - have)


def png_b64():
    img = Image.new('RGB', (832, 1216), (90, 120, 160))
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Comment', json.dumps({'prompt': 'red hair, ponytail, smile, outdoors', 'seed': 7, 'width': 832, 'height': 1216}))
    meta.add_text('Description', 'red hair, ponytail, smile, outdoors')
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=meta)
    return base64.b64encode(buf.getvalue()).decode()


def run(page):
    missing = icons_defined()
    check('every icon the app uses is in the icon list', not missing, ', '.join(missing))
    touch = Touch(page)
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    PROMPT = 'alpha, beta, gamma, delta, epsilon, zeta, eta, theta'

    def seed(prompt=PROMPT, char='red hair, ponytail, smile'):
        page.evaluate("""async ([p, c]) => { const s = await import('/js/store.js');
          await s.saveSettings({ promptMode: 'chips', showTranslation: true });
          s.replaceDraft({ ...s.state.draft, prompt: p, negative: 'lowres',
            characters: [{ id: 'cA', name: '红发', prompt: c, negative: '', pos: 'C3', enabled: true }] }); }""", [prompt, char])
        page.wait_for_timeout(350)

    seed()
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(500)
    base = lambda: page.locator('.workbench .prompt-editor').first
    chip = lambda name, ed=None: (ed or base()).locator('.chip', has=page.locator('.chip-main', has_text=name)).first
    bar = lambda: page.locator('.tag-sel-bar.show')
    count_text = lambda: bar().locator('.sel-count').inner_text() if bar().count() else 'no bar'
    picked = lambda ed=None: (ed or base()).locator('.chip.picked .chip-main').all_inner_texts()
    prompt = lambda: page.evaluate(DRAFT)['prompt']
    act = lambda label: bar().locator('.sel-act', has_text=label)

    def hold_release(name, ed=None, secs=0.6):
        x, y = center(chip(name, ed).bounding_box())
        touch.hold(x, y, secs)
        touch.up()
        page.wait_for_timeout(250)

    def tap(name, ed=None):
        x, y = center(chip(name, ed).bounding_box())
        touch.tap(x, y)
        page.wait_for_timeout(180)

    def drag_to(name, dst, *, before=True, ed=None, mid=None):
        """Outside picking: hold a tag, then drag it. While picking (1.7.4): drag a picked tag by its handle."""
        cb = chip(name, ed).bounding_box()
        picking = bar().count() > 0
        sx, sy = (cb['x'] + cb['width'] - 10, cb['y'] + cb['height'] / 2) if picking else center(cb)
        b = chip(dst, ed).bounding_box()
        tx = b['x'] + (4 if before else b['width'] - 4)
        ty = b['y'] + b['height'] / 2 + 22  # the carried copy floats 22 px above the finger
        touch.hold(sx, sy, 0.06 if picking else 0.55)
        touch.glide(sx, sy, tx, ty, 14)
        time.sleep(0.15)
        if mid:
            mid()
        touch.up()
        page.wait_for_timeout(250)

    # ---- long press and let go starts picking ----
    hold_release('beta')
    check('long press and let go starts picking', bar().count() == 1 and count_text() == '已选 1', count_text())
    check('… with that tag picked', picked() == ['beta'], str(picked()))
    check('… nothing was moved', prompt() == PROMPT, prompt())
    check('… and no tag editor opened', page.locator('.sheet-layer').count() == 0)
    check('the picking bar takes the place of the generate bar',
          page.evaluate("getComputedStyle(document.querySelector('.workbench .gen-bar')).visibility") == 'hidden')
    check('the add box is hidden while picking', not base().locator('.chip-add').is_visible())
    page.screenshot(path=f'{OUT}/150-01-picking.png')

    tap('delta')
    tap('zeta')
    check('tapping tags picks them', count_text() == '已选 3' and picked() == ['beta', 'delta', 'zeta'], f'{count_text()} {picked()}')
    tap('delta')
    check('tapping a picked tag drops it', count_text() == '已选 2' and picked() == ['beta', 'zeta'], str(picked()))
    tap('delta')
    check('taps never open the tag editor while picking', page.locator('.sheet-layer').count() == 0)

    # ---- drag the picked group ----
    seen = {}

    def mid():
        seen['ghost_stack'] = page.locator('.chip-ghost.stack').count()
        seen['ghost_count'] = page.locator('.chip-ghost .chip-count').inner_text() if page.locator('.chip-ghost .chip-count').count() else ''
        seen['gone'] = base().locator('.chip.chip-gone').count()
        seen['ph_count'] = base().locator('.chip.chip-placeholder .chip-count').inner_text() if base().locator('.chip.chip-placeholder .chip-count').count() else ''
        page.screenshot(path=f'{OUT}/150-02-group-drag.png')

    drag_to('zeta', 'alpha', before=True, mid=mid)
    check('a picked group is carried as one stack', seen.get('ghost_stack') == 1 and seen.get('ghost_count') == '3', str(seen))
    check('… the other picked tags fold into it while dragging', seen.get('gone') == 2 and seen.get('ph_count') == '3', str(seen))
    check('dropping puts all picked tags there in their order', prompt() == 'beta, delta, zeta, alpha, gamma, epsilon, eta, theta', prompt())
    check('… and they stay picked', picked() == ['beta', 'delta', 'zeta'] and count_text() == '已选 3', f'{picked()} {count_text()}')
    check('… with nothing left floating', page.locator('.chip-ghost').count() == 0 and page.locator('.chip-gone').count() == 0)

    # ---- to the end / to the front ----
    act('最后').click()
    page.wait_for_timeout(200)
    check('最后 moves the picked tags to the end', prompt() == 'alpha, gamma, epsilon, eta, theta, beta, delta, zeta', prompt())
    check('… and keeps them picked', picked() == ['beta', 'delta', 'zeta'], str(picked()))
    act('最前').click()
    page.wait_for_timeout(200)
    check('最前 moves them to the front', prompt() == 'beta, delta, zeta, alpha, gamma, epsilon, eta, theta', prompt())

    # ---- copy ----
    act('复制').click()
    page.wait_for_timeout(250)
    clip = page.evaluate('navigator.clipboard.readText()')
    check('复制 copies the picked tags', clip == 'beta, delta, zeta', clip)

    # ---- save the picked tags as a 素材片段 ----
    fits = page.evaluate("(() => { const b = document.querySelector('.tag-sel-bar'); return [b.scrollWidth, b.clientWidth, [...b.children].map(k => k.className + ':' + Math.round(k.getBoundingClientRect().width))]; })()")
    check('all six actions fit in the bar on a 390 px phone', fits[0] <= fits[1] + 1, str(fits))
    page.screenshot(path=f'{OUT}/150-05-save-bar.png')
    act('存片段').click()
    page.wait_for_timeout(300)
    name_input = page.locator('.sheet-layer input.input').last
    check('存片段 asks for a name, with a guess from the tags', name_input.input_value().startswith('beta') and '等 3 个' in name_input.input_value(), name_input.input_value())
    name_input.fill('三个希腊字母')
    page.locator('.sheet-actions .btn.primary').last.click()
    page.wait_for_timeout(400)
    m = page.evaluate("import('/js/store.js').then(s => s.state.materials.find(m => m.name === '三个希腊字母'))")
    check('only the picked tags are saved, in order', m and m['kind'] == 'snippet' and m['text'] == 'beta, delta, zeta', str(m))
    check('… and picking goes on', bar().count() == 1 and count_text() == '已选 3')
    check('the toast offers to go and look', '已存为素材片段「三个希腊字母」' in page.locator('#toast').inner_text() and page.locator('#toast .toast-act', has_text='去看看').count() == 1)
    # a weighted tag keeps its weight
    tap('beta')
    tap('delta')
    tap('zeta')
    page.evaluate("""async () => { const s = await import('/js/store.js'); s.setDraft({ prompt: '1.3::beta::, delta, {zeta}, alpha, gamma, epsilon, eta, theta' }); }""")
    page.wait_for_timeout(300)
    if bar().count() == 0:
        hold_release('alpha')
    else:
        tap('alpha')
    tap('zeta')
    act('存片段').click()
    page.wait_for_timeout(300)
    page.locator('.sheet-layer input.input').last.fill('带权重')
    page.locator('.sheet-actions .btn.primary').last.click()
    page.wait_for_timeout(400)
    m2 = page.evaluate("import('/js/store.js').then(s => s.state.materials.find(m => m.name === '带权重'))")
    want = page.evaluate("""async () => { const p = await import('/js/prompt.js'); const c = p.parseChips('1.3::beta::, delta, {zeta}, alpha'); return p.chipsToString([c[2], c[3]]); }""")
    check('weights are kept in the snippet', m2 and m2['text'] == want, f"{m2 and m2['text']} != {want}")
    page.locator('#toast .toast-act', has_text='去看看').click()
    page.wait_for_timeout(500)
    check('去看看 opens 素材 with the new snippet there', page.locator('.materials').is_visible() and page.locator('.materials', has_text='带权重').count() == 1)
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(400)
    page.evaluate("""async () => { const s = await import('/js/store.js'); s.setDraft({ prompt: 'beta, delta, zeta, alpha, gamma, epsilon, eta, theta' }); }""")
    page.wait_for_timeout(300)
    if bar().count() == 0:
        hold_release('beta')
    for t in ('beta', 'delta', 'zeta'):
        if t not in picked():
            tap(t)
    for t in picked():
        if t not in ('beta', 'delta', 'zeta'):
            tap(t)
    page.set_viewport_size({'width': 360, 'height': 780})
    page.wait_for_timeout(300)
    narrow = page.evaluate("(() => { const b = document.querySelector('.tag-sel-bar'); const del = [...b.querySelectorAll('.sel-act')].pop(); b.scrollLeft = b.scrollWidth; const r = del.getBoundingClientRect(); return { scroll: b.scrollWidth > b.clientWidth, reach: r.right <= innerWidth + 1 && r.left >= 0 }; })()")
    check('on a 360 px phone the bar slides sideways so every action is reachable', narrow['reach'], str(narrow))
    page.set_viewport_size({'width': 390, 'height': 844})
    page.wait_for_timeout(300)
    page.evaluate("document.querySelector('.tag-sel-bar').scrollLeft = 0")

    # ---- delete with undo ----
    act('删除').click()
    page.wait_for_timeout(250)
    check('删除 removes the picked tags', prompt() == 'alpha, gamma, epsilon, eta, theta', prompt())
    check('… and ends picking', bar().count() == 0 and base().locator('.chip.picked').count() == 0)
    check('… and the generate bar is back', page.evaluate("getComputedStyle(document.querySelector('.workbench .gen-bar')).visibility") == 'visible')
    toast_txt = page.locator('#toast.show').inner_text() if page.locator('#toast.show').count() else ''
    check('a toast offers to undo', '已删除 3 个 Tag' in toast_txt and '撤销' in toast_txt, toast_txt)
    page.screenshot(path=f'{OUT}/150-03-undo.png')
    page.locator('#toast .toast-act').click()
    page.wait_for_timeout(250)
    check('撤销 brings them back in place', prompt() == 'beta, delta, zeta, alpha, gamma, epsilon, eta, theta', prompt())
    check('… and shows them again', base().locator('.chip .chip-main').all_inner_texts()[:3] == ['beta', 'delta', 'zeta'])

    # ---- 全选 / 全不选, back button ----
    hold_release('gamma')
    act('全选').click()
    page.wait_for_timeout(150)
    check('全选 picks every tag', count_text() == '已选 8' and len(picked()) == 8, count_text())
    check('… and the button turns into 全不选', act('全不选').count() == 1)
    act('全不选').click()
    page.wait_for_timeout(150)
    check('全不选 clears the picks', count_text() == '已选 0' and not picked())
    check('… and the actions wait for a pick', act('删除').is_disabled() and act('最前').is_disabled() and not act('全选').is_disabled())
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(200)
    check('the back button ends picking', bar().count() == 0 and base().locator('.chip-check').count() == 0)

    # ---- in picking mode (1.7.4): holding an unpicked tag carries nothing, handles carry the picked ones ----
    hold_release('alpha')
    tap('epsilon')
    check('picking alpha and epsilon', picked() == ['alpha', 'epsilon'] and prompt() == 'beta, delta, zeta, alpha, gamma, epsilon, eta, theta', f'{picked()} {prompt()}')
    sx, sy = center(chip('theta').bounding_box())
    tb = chip('beta').bounding_box()
    touch.hold(sx, sy, 0.55)
    touch.glide(sx, sy, tb['x'] + 4, tb['y'] + tb['height'] / 2 + 22, 14)
    time.sleep(0.15)
    ghosts = page.locator('.chip-ghost').count()
    touch.up()
    page.wait_for_timeout(250)
    check('holding an unpicked tag, then dragging, carries nothing', ghosts == 0 and prompt() == 'beta, delta, zeta, alpha, gamma, epsilon, eta, theta', f'{ghosts} {prompt()}')
    # (that sideways drag was a swipe and picked a run; start over with alpha and epsilon.
    #  Not tapping by name here: has_text matches 'eta' inside 'beta' and 'theta'.)
    if act('全不选').count() == 0:
        act('全选').click()
        page.wait_for_timeout(150)
    act('全不选').click()
    page.wait_for_timeout(150)
    tap('alpha')
    tap('epsilon')
    drag_to('epsilon', 'beta', before=True)
    check('a handle carries the picked tags', prompt() == 'alpha, epsilon, beta, delta, zeta, gamma, eta, theta', prompt())
    check('… and they stay picked', picked() == ['alpha', 'epsilon'], str(picked()))
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(200)

    # ---- tags far apart gather where they are dropped ----
    seed('a1, a2, a3, a4, a5, a6, a7')
    hold_release('a1')
    tap('a4')
    tap('a7')
    drag_to('a4', 'a6', before=False)
    check('tags far apart gather at the drop point', prompt() == 'a2, a3, a5, a6, a1, a4, a7', prompt())
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(200)

    # weights and random blocks keep their form when moved as a group
    seed('1.2::alpha::, {beta}, [gamma], delta, __pose__')
    want = page.evaluate("""async () => { const p = await import('/js/prompt.js');
      const c = p.parseChips('1.2::alpha::, {beta}, [gamma], delta, __pose__'); return p.chipsToString([c[1], c[3], c[4], c[0], c[2]]); }""")
    nth = lambda k: base().locator('.chip').nth(k)
    x, y = center(nth(0).bounding_box())
    touch.hold(x, y, 0.6)
    touch.up()
    page.wait_for_timeout(250)
    x, y = center(nth(2).bounding_box())
    touch.tap(x, y)
    page.wait_for_timeout(180)
    act('最后').click()
    page.wait_for_timeout(200)
    check('weighted tags keep their form when moved together', prompt() == want, f'{prompt()} != {want}')
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(200)

    # ---- only one box picks at a time ----
    seed()
    hold_release('beta')
    ched = page.locator('.workbench .prompt-editor', has=page.locator('.pe-title', has_text='红发')).first
    ched.scroll_into_view_if_needed()
    page.wait_for_timeout(200)
    hold_release('ponytail', ched)
    check('picking in another box ends the first one', page.locator('.tag-sel-bar').count() == 1 and base().locator('.chip.picked').count() == 0 and picked(ched) == ['ponytail'],
          f"bars={page.locator('.tag-sel-bar').count()} base={base().locator('.chip.picked').count()} ch={picked(ched)}")
    act('删除').click()
    page.wait_for_timeout(250)
    d = page.evaluate(DRAFT)
    check('deleting in a character box changes only that character', d['characters'][0]['prompt'] == 'red hair, smile' and d['prompt'] == PROMPT, f"{d['characters'][0]['prompt']} | {d['prompt']}")
    base().scroll_into_view_if_needed()
    page.wait_for_timeout(200)

    # ---- the ⋮ menu ----
    base().locator('.pe-head .icon-btn[title="更多"]').click()
    page.wait_for_timeout(300)
    page.locator('.sheet-layer .choice, .sheet-layer button', has_text='选择多个 Tag').first.click()
    page.wait_for_timeout(350)
    check('the ⋮ menu can start picking', bar().count() == 1 and count_text() == '已选 0', count_text())
    tap('gamma')
    check('… and taps pick from there', picked() == ['gamma'])

    # ---- switching the box to text ends picking ----
    base().locator('.pe-head .icon-btn[title="切换为文本"]').click()
    page.wait_for_timeout(250)
    check('switching to text ends picking', bar().count() == 0 and base().locator('textarea.pe-text').count() == 1)
    base().locator('.pe-head .icon-btn[title="切换为 Tag"]').click()
    page.wait_for_timeout(250)

    # ---- a change from elsewhere (e.g. 读图, 组合) ends picking ----
    hold_release('beta')
    seed('one, two, three')
    check('the prompt being replaced ends picking', page.locator('.tag-sel-bar').count() == 0 and not page.evaluate("document.querySelector('.workbench').classList.contains('tag-selecting')"))

    # ---- the plain flows still work ----
    tap('two')
    check('outside picking a tap opens the tag editor', page.locator('.sheet-layer').count() == 1)
    check('… which tells about picking', '原地松手可以多选' in page.locator('.sheet-layer').inner_text())
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(300)
    drag_to('one', 'three', before=False)
    check('a single tag still drags on its own', prompt() == 'two, three, one' and bar().count() == 0, prompt())

    # ---- inside 局部重绘's prompt sheet the bar shows on top of the sheet ----
    page.evaluate("""async (b64) => { const s = await import('/js/store.js');
      const rec = await s.addImage(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), { source: 'import' });
      const ip = await import('/js/inpaint.js'); ip.openInpaint(rec || s.state.images[0], () => {}); }""", png_b64())
    page.wait_for_selector('.inpaint-layer.open')
    page.wait_for_timeout(500)
    box = page.locator('.ip-wrap').bounding_box()
    cx, cy = box['x'] + box['width'] * 0.5, box['y'] + box['height'] * 0.4
    page.mouse.move(cx - 40, cy)
    page.mouse.down()
    for k in range(1, 9):
        page.mouse.move(cx - 40 + k * 10, cy + (k % 2) * 6)
    page.mouse.up()
    page.wait_for_timeout(200)
    page.locator('.ip-next .btn').click()
    page.wait_for_selector('.sheet-layer .ip-prompts .chip')
    page.wait_for_timeout(400)
    ipchip = page.locator('.sheet-layer .ip-prompts .prompt-editor').first.locator('.chip').first
    x, y = center(ipchip.bounding_box())
    touch.hold(x, y, 0.6)
    touch.up()
    page.wait_for_timeout(300)
    ipbar = page.locator('.sheet-layer .tag-sel-bar.show')
    on_top = page.evaluate("""() => { const b = document.querySelector('.tag-sel-bar.show'); if (!b) return false;
      const r = b.getBoundingClientRect(); const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return b.contains(e); }""")
    check('in the 局部重绘 sheet picking works and its bar is on top', ipbar.count() == 1 and on_top, f'bars={ipbar.count()} top={on_top}')
    page.screenshot(path=f'{OUT}/150-04-inpaint.png')
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(250)
    check('… and back ends it there too', page.locator('.tag-sel-bar').count() == 0)

    problems = page.evaluate('window.__domProblems')
    check('no array or object turned into text', not problems, '; '.join(problems[:5]))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
    ctx.grant_permissions(['clipboard-read', 'clipboard-write'], origin=f'http://127.0.0.1:{PORT}')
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
