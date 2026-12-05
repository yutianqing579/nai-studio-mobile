"""v1.7.3 checks: while picking tags, a sideways swipe over them picks (or unpicks) a run of tags,
like picking photos in a phone gallery. Up and down still scroll, and a tap still picks one. Since 1.7.4
the picked tags move only by the handle on their right (at once, no holding); holding a tag's body
carries nothing. Touch input is real CDP touch events."""
import json, threading, http.server, socketserver, functools, os, time
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.environ.get('WWW') or os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8806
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


class Touch:
    def __init__(self, page):
        self.cdp = page.context.new_cdp_session(page)

    def ev(self, kind, pts):
        self.cdp.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [{'x': x, 'y': y, 'id': i + 1} for i, (x, y) in enumerate(pts)]})

    def down(self, x, y):
        self.ev('touchStart', [(x, y)])

    def glide(self, x0, y0, x1, y1, steps=12, pause=0.02):
        for k in range(1, steps + 1):
            self.ev('touchMove', [(x0 + (x1 - x0) * k / steps, y0 + (y1 - y0) * k / steps)])
            time.sleep(pause)

    def up(self):
        self.ev('touchEnd', [])

    def path(self, pts, steps=10, pause=0.02, before_up=None):
        """Finger down on the first point, through the others, then up."""
        self.down(*pts[0])
        time.sleep(0.03)
        for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
            self.glide(x0, y0, x1, y1, steps, pause)
        time.sleep(0.05)
        if before_up:
            before_up()
        self.up()

    def tap(self, x, y):
        self.down(x, y)
        time.sleep(0.05)
        self.up()


def center(box):
    return box['x'] + box['width'] / 2, box['y'] + box['height'] / 2


def words(n):
    return [f'w{k:02d}' for k in range(1, n + 1)]


def run(page):
    touch = Touch(page)
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')

    def seed(prompt):
        page.evaluate("""async (p) => { const s = await import('/js/store.js');
          await s.saveSettings({ promptMode: 'chips', showTranslation: true, danbooru: false });
          s.replaceDraft({ ...s.state.draft, prompt: p, negative: 'lowres',
            characters: [{ id: 'cA', name: '红发', prompt: 'red hair, ponytail, smile, blue eyes, long hair', negative: '', pos: 'C3', enabled: true }] }); }""", prompt)
        page.wait_for_timeout(350)

    W = words(30)
    seed(', '.join(W))
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(500)
    base = lambda: page.locator('.workbench .prompt-editor').first
    chip = lambda name, ed=None: (ed or base()).locator('.chip', has=page.locator('.chip-main', has_text=name)).first
    bar = lambda: page.locator('.tag-sel-bar.show')
    count_text = lambda: bar().locator('.sel-count').inner_text() if bar().count() else 'no bar'
    picked = lambda ed=None: (ed or base()).locator('.chip.picked .chip-main').all_inner_texts()
    prompt = lambda: page.evaluate(DRAFT)['prompt']
    act = lambda label: bar().locator('.sel-act', has_text=label)
    pt = lambda name, fx=0.5, ed=None: (lambda b: (b['x'] + b['width'] * fx, b['y'] + b['height'] / 2))(chip(name, ed).bounding_box())
    line_of = lambda name: round(chip(name).bounding_box()['y'])

    def scroller_top():
        return page.evaluate("""() => { const c = document.querySelector('.workbench .prompt-editor .chip');
          for (let n = c.parentElement; n; n = n.parentElement) { const o = getComputedStyle(n).overflowY;
            if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight + 1) return n.scrollTop; }
          return document.scrollingElement.scrollTop; }""")

    def set_scroll(v):
        page.evaluate("""(v) => { const c = document.querySelector('.workbench .prompt-editor .chip');
          for (let n = c.parentElement; n; n = n.parentElement) { const o = getComputedStyle(n).overflowY;
            if ((o === 'auto' || o === 'scroll') && n.scrollHeight > n.clientHeight + 1) { n.scrollTop = v; return; } }
          document.scrollingElement.scrollTop = v; }""", v)
        page.wait_for_timeout(120)

    def clear_picks():
        if picked():
            if act('全不选').count() == 0:
                act('全选').click()
                page.wait_for_timeout(120)
            act('全不选').click()
            page.wait_for_timeout(150)

    def tap(name):
        touch.tap(*pt(name))
        page.wait_for_timeout(180)

    # a sideways swipe outside picking does nothing at all
    chip('w01').scroll_into_view_if_needed()
    page.wait_for_timeout(150)
    touch.path([pt('w02'), pt('w04')])
    page.wait_for_timeout(300)
    check('outside picking a sideways swipe picks nothing and starts nothing', bar().count() == 0 and page.locator('.sheet-layer').count() == 0 and prompt() == ', '.join(W))

    # start picking with the ⋮ menu, nothing picked
    page.evaluate("document.querySelectorAll('.workbench .prompt-editor')[0].scrollIntoView({block: 'start'})")
    touch.down(*pt('w01'))
    time.sleep(0.6)
    touch.up()
    page.wait_for_timeout(300)
    check('long press and let go starts picking', bar().count() == 1 and count_text() == '已选 1', count_text())
    check('the first time, a toast tells about swiping', '横着滑过 Tag' in page.locator('#toast').inner_text(), page.locator('#toast').inner_text())
    check('… once: it is remembered', page.evaluate("import('/js/store.js').then(s => s.state.settings.hintSwipePick)") is True)
    check('the tags area lets the page scroll up and down only', page.evaluate("getComputedStyle(document.querySelector('.workbench .prompt-editor .chips')).touchAction") == 'pan-y')
    tap('w01')
    check('a tap still unpicks a tag', picked() == [] and count_text() == '已选 0', str(picked()))

    # ---- along one line ----
    same_line = [w for w in W if line_of(w) == line_of('w01')]
    check('the test has at least four tags on the first line', len(same_line) >= 4, str(same_line))
    t0 = scroller_top()
    seen = {}
    touch.path([pt('w01', 0.3), pt(same_line[3], 0.6)], before_up=lambda: seen.update(mid=picked(), cls=page.evaluate("document.querySelector('.workbench .prompt-editor').classList.contains('swiping')")))
    page.wait_for_timeout(250)
    check('swiping sideways over four tags picks all four', picked() == same_line[:4] and count_text() == '已选 4', f'{picked()} {count_text()}')
    check('… they light up while the finger is still down', seen.get('mid') == same_line[:4] and seen.get('cls') is True, str(seen))
    check('… the tag the finger lifts on is not toggled back', same_line[3] in picked())
    check('… the page does not scroll', scroller_top() == t0, f'{t0} -> {scroller_top()}')
    check('… and no tag moved, no editor opened', prompt() == ', '.join(W) and page.locator('.sheet-layer').count() == 0 and page.locator('.chip-ghost').count() == 0)
    check('the swiping look is gone after the finger lifts', not page.evaluate("document.querySelector('.workbench .prompt-editor').classList.contains('swiping')"))

    # starting on a picked tag unpicks the run
    touch.path([pt(same_line[1], 0.4), pt(same_line[2], 0.6)])
    page.wait_for_timeout(250)
    check('a swipe that starts on a picked tag unpicks the run', picked() == [same_line[0], same_line[3]], str(picked()))

    # leftwards works the same
    clear_picks()
    touch.path([pt(same_line[3], 0.7), pt(same_line[1], 0.3)])
    page.wait_for_timeout(250)
    check('swiping leftwards picks the run too', picked() == same_line[1:4], str(picked()))

    # ---- onto the next lines: the run follows prompt order ----
    clear_picks()
    second = [w for w in W if line_of(w) > line_of('w01')]
    nxt = second[0]
    third = [w for w in W if line_of(w) > line_of(nxt)]
    target = third[1] if len(third) > 1 else second[-1]
    sx, sy = pt(same_line[1], 0.5)
    tx, ty = pt(target, 0.5)
    touch.path([(sx, sy), (sx + 40, sy + 4), (tx, ty)], steps=14)
    page.wait_for_timeout(250)
    want = W[W.index(same_line[1]): W.index(target) + 1]
    check('going on to lower lines takes every tag in between, in prompt order', picked() == want, f'{picked()} != {want}')

    # going back gives tags their old state
    clear_picks()
    tap(same_line[0])  # picked before the swipe: must stay picked
    s1 = pt(same_line[1], 0.4)
    far = pt(same_line[-1], 0.5)
    back = pt(same_line[2], 0.5)
    seen = {}
    touch.path([s1, far, back], before_up=lambda: seen.update(mid=picked()))
    page.wait_for_timeout(250)
    check('going back unpicks the tags passed over again', picked() == same_line[:3], f'{picked()} != {same_line[:3]}')
    check('… while tags picked before the swipe stay picked', same_line[0] in picked())

    # a swipe starting in the gap between two tags still works
    clear_picks()
    b1 = chip(same_line[0]).bounding_box()
    gx, gy = b1['x'] + b1['width'] + 2, b1['y'] + b1['height'] / 2
    touch.path([(gx, gy), pt(same_line[2], 0.6)])
    page.wait_for_timeout(250)
    check('a swipe can start in the gap between tags', picked() and picked()[-1] == same_line[2] and len(picked()) in (2, 3), str(picked()))

    # ---- up and down still scroll ----
    seed(', '.join(words(140)))
    page.wait_for_timeout(300)
    if bar().count() == 0:
        touch.down(*pt('w01'))
        time.sleep(0.6)
        touch.up()
        page.wait_for_timeout(300)
    clear_picks()
    set_scroll(0)
    x, y = pt('w30')
    t0 = scroller_top()
    touch.path([(x, y + 60), (x, y - 200)], steps=10, pause=0.016)
    page.wait_for_timeout(500)
    check('while picking, swiping up over the tags still scrolls the page', scroller_top() > t0 + 40, f'{t0} -> {scroller_top()}')
    check('… and picks nothing', picked() == [] and count_text() == '已选 0', str(picked()))

    # ---- near the bottom edge the page scrolls on and the run grows ----
    set_scroll(0)
    vis = page.evaluate("""() => { const vb = document.querySelector('.workbench .gen-bar, .tag-sel-bar'); const bar = document.querySelector('.tag-sel-bar').getBoundingClientRect().top;
      return [...document.querySelectorAll('.workbench .prompt-editor .chips > .chip')].filter(c => { const r = c.getBoundingClientRect(); return r.top >= 0 && r.bottom <= bar; }).map(c => c.querySelector('.chip-main').textContent); }""")
    start_name = vis[1]
    sx, sy = pt(start_name)
    t0 = scroller_top()
    bar_top = page.evaluate("document.querySelector('.tag-sel-bar').getBoundingClientRect().top")
    edge_y = min(bar_top - 10, page.viewport_size['height'] - 20)
    touch.down(sx, sy)
    time.sleep(0.03)
    touch.glide(sx, sy, sx + 40, sy + 2, 4)
    touch.glide(sx + 40, sy + 2, sx + 40, edge_y, 12)
    time.sleep(1.2)
    held = {'top': scroller_top(), 'n': len(picked())}
    touch.up()
    page.wait_for_timeout(300)
    check('holding the finger near the bottom edge scrolls the page on', held['top'] > t0 + 100, f"{t0} -> {held['top']}")
    check('… and the run grows past the tags first on screen', held['n'] > len(vis), f"{held['n']} picked, {len(vis)} were on screen")
    got = picked()
    allw = words(140)
    check('… still one unbroken run in prompt order', got == allw[allw.index(start_name): allw.index(start_name) + len(got)], f'{got[:3]}…{got[-3:]}')

    # a sideways swipe right at the bottom edge does not scroll by itself
    clear_picks()
    set_scroll(0)
    low = [n for n in allw if (lambda b: b and b['y'] + b['height'] < bar_top - 2 and b['y'] + b['height'] > bar_top - 70)(chip(n).bounding_box())]
    if len(low) >= 2:
        t0 = scroller_top()
        touch.path([pt(low[0]), pt(low[1])])
        page.wait_for_timeout(300)
        check('a sideways swipe on the lowest line does not scroll the page by itself', scroller_top() == t0 and picked() == low[:2], f'{t0} -> {scroller_top()}, {picked()}')
    else:
        check('found tags on the lowest visible line', False, str(low))

    # ---- holding still still drags the picked tags ----
    seed(', '.join(W))
    page.wait_for_timeout(300)
    page.evaluate("document.querySelectorAll('.workbench .prompt-editor')[0].scrollIntoView({block: 'start'})")
    if bar().count() == 0:
        touch.down(*pt('w01'))
        time.sleep(0.6)
        touch.up()
        page.wait_for_timeout(300)
    clear_picks()
    touch.path([pt('w01', 0.3), pt('w02', 0.7)])
    page.wait_for_timeout(250)
    check('w01 and w02 picked by a swipe', picked() == ['w01', 'w02'], str(picked()))
    # 1.7.4: holding a tag's body no longer carries anything; only the handle of a picked tag does
    grip = lambda name: chip(name).locator('.chip-grip')
    grip_shown = lambda name: grip(name).evaluate("g => getComputedStyle(g).visibility === 'visible'")
    check('picked tags show a drag handle', grip_shown('w01') and grip_shown('w02'))
    check('… unpicked tags do not', not grip_shown('w03'))
    widths = lambda: [round(b['width']) for b in (chip(n).bounding_box() for n in ('w03', 'w04'))]
    w_before = widths()
    tap('w03')
    check('picking a tag does not change tag widths (no rows shifting)', widths() == w_before, f'{w_before} -> {widths()}')
    tap('w03')
    sx, sy = pt('w02')
    eb = chip('w06').bounding_box()
    seen = {}
    touch.down(sx, sy)
    time.sleep(0.55)
    touch.glide(sx, sy, eb['x'] + eb['width'] - 4, eb['y'] + eb['height'] / 2 + 22, 14)
    time.sleep(0.15)
    seen['ghost'] = page.locator('.chip-ghost').count()
    touch.up()
    page.wait_for_timeout(300)
    check('holding a tag still, then moving, carries nothing', seen.get('ghost') == 0 and prompt() == ', '.join(W), f'{seen} {prompt()[:40]}')
    clear_picks()
    touch.path([pt('w01', 0.3), pt('w02', 0.7)])
    page.wait_for_timeout(250)
    gb = grip('w02').bounding_box()
    gx, gy = gb['x'] + gb['width'] / 2, gb['y'] + gb['height'] / 2
    eb = chip('w06').bounding_box()
    touch.down(gx, gy)
    time.sleep(0.06)  # no holding: the handle picks the tags up at once
    touch.glide(gx, gy, eb['x'] + eb['width'] - 4, eb['y'] + eb['height'] / 2 + 22, 14)
    time.sleep(0.15)
    seen = {'ghost': page.locator('.chip-ghost.stack').count(), 'picked': sorted(picked())}
    touch.up()
    page.wait_for_timeout(300)
    check('dragging a handle at once carries the picked tags (no swipe picking)', seen.get('ghost') == 1 and seen['picked'] == ['w01', 'w02'], str(seen))
    order = [t.strip() for t in prompt().split(',')]
    check('… and drops them there, together', order != W and order.index('w02') == order.index('w01') + 1 and order.index('w01') > 2, prompt()[:60])
    check('… still picked afterwards', picked() == ['w01', 'w02'], str(picked()))
    gb = grip('w01').bounding_box()
    before = prompt()
    touch.tap(gb['x'] + gb['width'] / 2, gb['y'] + gb['height'] / 2)
    page.wait_for_timeout(300)
    check('a tap on a handle neither unpicks the tag nor moves it', picked() == ['w01', 'w02'] and prompt() == before and page.locator('.chip-ghost').count() == 0, f'{picked()} {prompt()[:40]}')
    act('全选').click()
    page.wait_for_timeout(150)
    check('with every tag picked there is nothing to move: no handles', not grip_shown('w01'))
    clear_picks()

    # ---- a cancelled swipe leaves the picks as they were ----
    clear_picks()
    first = base().locator('.chips > .chip .chip-main').first.inner_text()
    tap(first)
    r = page.evaluate("""() => new Promise((res) => {
      const chips = [...document.querySelectorAll('.workbench .prompt-editor .chips > .chip')];
      const a = chips[1].getBoundingClientRect(), b = chips[3].getBoundingClientRect();
      const o = { bubbles: true, cancelable: true, composed: true, pointerId: 77, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1 };
      const y = a.top + a.height / 2;
      chips[1].dispatchEvent(new PointerEvent('pointerdown', { ...o, clientX: a.left + 4, clientY: y }));
      let x = a.left + 4;
      const step = () => {
        x += 12;
        chips[1].dispatchEvent(new PointerEvent('pointermove', { ...o, clientX: x, clientY: y }));
        if (x < b.left + 8) return setTimeout(step, 16);
        const mid = document.querySelectorAll('.workbench .prompt-editor .chip.picked').length;
        chips[1].dispatchEvent(new PointerEvent('pointercancel', { ...o, buttons: 0, clientX: x, clientY: y }));
        setTimeout(() => res({ mid, after: [...document.querySelectorAll('.workbench .prompt-editor .chip.picked .chip-main')].map(c => c.textContent) }), 60);
      };
      setTimeout(step, 16);
    })""")
    check('a swipe the system cancels gives the picks back as they were', r['mid'] == 4 and r['after'] == [first], str(r))

    # ---- the same works in a character box, and in the 局部重绘-free overlay boxes too ----
    clear_picks()
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(250)
    char_ed = page.locator('.workbench .prompt-editor', has=page.locator('.chip-main', has_text='ponytail')).first
    if char_ed.count():
        char_ed.scroll_into_view_if_needed()
        page.wait_for_timeout(200)
        touch.down(*pt('red hair', ed=char_ed))
        time.sleep(0.6)
        touch.up()
        page.wait_for_timeout(300)
        tap_xy = pt('red hair', ed=char_ed)
        touch.tap(*tap_xy)
        page.wait_for_timeout(200)
        names = char_ed.locator('.chips > .chip .chip-main').all_inner_texts()
        cl = [n for n in names if round(chip(n, char_ed).bounding_box()['y']) == round(chip(names[0], char_ed).bounding_box()['y'])]
        if len(cl) >= 3:
            touch.path([pt(cl[0], 0.3, char_ed), pt(cl[2], 0.6, char_ed)])
            page.wait_for_timeout(250)
            check('a character box picks by swiping too', picked(char_ed) == cl[:3], f'{picked(char_ed)} {cl}')
        else:
            check('character box has three tags on a line', False, str(names))
        page.screenshot(path=f'{OUT}/173-02-character.png')
        page.evaluate('window.__onBack()')
        page.wait_for_timeout(250)
    else:
        check('found the character box', False)

    # screenshot of a swipe in progress
    seed(', '.join(W))
    page.wait_for_timeout(300)
    page.evaluate("document.querySelectorAll('.workbench .prompt-editor')[0].scrollIntoView({block: 'start'})")
    page.wait_for_timeout(150)
    touch.down(*pt('w01'))
    time.sleep(0.6)
    touch.up()
    page.wait_for_timeout(300)
    clear_picks()
    sx, sy = pt('w02', 0.3)
    touch.down(sx, sy)
    time.sleep(0.03)
    tx, ty = pt('w09')
    touch.glide(sx, sy, sx + 30, sy + 2, 4)
    touch.glide(sx + 30, sy + 2, tx, ty, 10)
    time.sleep(0.1)
    page.screenshot(path=f'{OUT}/173-01-swiping.png')
    touch.up()
    page.wait_for_timeout(200)
    check('the screenshot swipe picked w02…w09', picked() == [f'w{k:02d}' for k in range(2, 10)], str(picked()))

    # the hint does not come back
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(2700)
    touch.down(*pt('w01'))
    time.sleep(0.6)
    touch.up()
    page.wait_for_timeout(300)
    check('the swipe hint shows only the first time', '横着滑过' not in (page.locator('#toast').inner_text() or '') or 'show' not in (page.locator('#toast').get_attribute('class') or ''))
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(200)

    # the tag editor's help line mentions it
    tap('w03')
    help_txt = page.locator('.sheet-layer .chip-drag-hint').inner_text() if page.locator('.sheet-layer .chip-drag-hint').count() else ''
    check('the tag editor help mentions swiping while picking', '横着滑过' in help_txt, help_txt)
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(250)

    problems = page.evaluate('window.__domProblems')
    check('no array, object or null turned into text', not problems, '; '.join(problems[:5]))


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
        import traceback
        traceback.print_exc()
        print('CRASH', ex.__class__.__name__, str(ex)[:700])
        page.screenshot(path=f'{OUT}/fail.png')
        results.append(('crash', False))
    browser.close()
srv.shutdown()
print('ERRORS', errors)
failed = [n for n, ok in results if not ok]
print(f'{len(results) - len(failed)}/{len(results)} passed', 'FAILED: ' + ', '.join(failed) if failed else '')
