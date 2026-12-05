"""v1.7.4 checks: a long press on a tag never buzzes for nothing. After long use it sometimes did:
a drag whose end got lost (the system took the touch) left the box "carrying" for good, and a redraw
while a tag was held (a Danbooru lookup coming back, typed text being committed when the box lost focus)
swapped the held tag out. Touch input is real CDP touch events; the lost end is replayed with
synthetic events, since a real browser always delivers it."""
import json, threading, http.server, socketserver, functools, os, sys, time
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.environ.get('WWW') or os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8812
GUARD = open(os.path.join(HERE, 'dom_guard.js'), encoding='utf8').read()
# count the buzzes (the web build falls back to navigator.vibrate)
BUZZ = "window.__buzz = 0; navigator.vibrate = () => { window.__buzz++; return true; };"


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
PROMPT = 'red hair, blue eyes, smile, ponytail, school uniform, outdoors'


class Touch:
    def __init__(self, page):
        self.cdp = page.context.new_cdp_session(page)

    def ev(self, kind, pts):
        self.cdp.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [{'x': x, 'y': y, 'id': 1} for (x, y) in pts]})

    def down(self, x, y):
        self.ev('touchStart', [(x, y)])

    def up(self):
        self.ev('touchEnd', [])


def run(page):
    touch = Touch(page)
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')

    def seed(prompt=PROMPT):
        page.evaluate("""async (p) => { const s = await import('/js/store.js');
          await s.saveSettings({ promptMode: 'chips', showTranslation: true, danbooru: false, hintSwipePick: true });
          s.replaceDraft({ ...s.state.draft, prompt: p, negative: 'lowres',
            characters: [{ id: 'cA', name: '雀斑', prompt: 'freckles, short hair, glasses', negative: '', pos: 'C3', enabled: true }] }); }""", prompt)
        page.wait_for_timeout(350)

    seed()
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(500)
    base = lambda: page.locator('.workbench .prompt-editor').first
    chip = lambda name: base().locator('.chip', has=page.locator('.chip-main', has_text=name)).first
    bar = lambda: page.locator('.tag-sel-bar.show')
    picked = lambda: base().locator('.chip.picked .chip-main').all_inner_texts()
    prompt = lambda: page.evaluate(DRAFT)['prompt']
    buzz = lambda: page.evaluate('window.__buzz')

    def pt(name, fx=0.35):
        b = chip(name).bounding_box()
        return b['x'] + b['width'] * fx, b['y'] + b['height'] / 2

    def hold_release(name, secs=0.6, during=None):
        touch.down(*pt(name))
        if during:
            time.sleep(0.18)
            during()
            time.sleep(secs - 0.18)
        else:
            time.sleep(secs)
        touch.up()
        page.wait_for_timeout(300)

    def end_picking():
        if bar().count():
            page.evaluate('window.__onBack()')
            page.wait_for_timeout(200)

    base().scroll_into_view_if_needed()
    page.wait_for_timeout(150)

    # ---- a drag whose end never arrives must not stop later long presses ----
    b0 = buzz()
    lost = page.evaluate("""() => new Promise((res) => {
      const ed = document.querySelector('.workbench .prompt-editor');
      const c = [...ed.querySelectorAll('.chips > .chip')].find((x) => x.textContent.includes('smile'));
      const r = c.getBoundingClientRect(), x = r.left + 8, y = r.top + r.height / 2;
      const o = { bubbles: true, cancelable: true, composed: true, pointerId: 41, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1, clientX: x, clientY: y };
      const t = new Touch({ identifier: 41, target: c, clientX: x, clientY: y });
      c.dispatchEvent(new PointerEvent('pointerdown', o));
      c.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, cancelable: true, touches: [t], targetTouches: [t], changedTouches: [t] }));
      setTimeout(() => {
        const carrying = !!document.querySelector('.chip-ghost');
        // the browser cancels the pointer, and the touch's end is lost: no touchend, no touchcancel
        c.dispatchEvent(new PointerEvent('pointercancel', { ...o, buttons: 0 }));
        setTimeout(() => res({ carrying, still: !!document.querySelector('.chip-ghost') }), 80);
      }, 520);
    })""")
    check('(set-up) the replayed press picked a tag up and its end got lost', lost['carrying'] and lost['still'], str(lost))
    hold_release('ponytail')
    check('the next long press still works: it starts picking with that tag', bar().count() == 1 and picked() == ['ponytail'], f'{bar().count()} {picked()}')
    check('… the lost drag was put back: no copy left floating, order unchanged', page.locator('.chip-ghost').count() == 0 and page.locator('.chip-placeholder').count() == 0 and prompt() == PROMPT, prompt())
    end_picking()

    # ---- a redraw while a tag is held (a Danbooru lookup coming back) waits for the finger ----
    def lookup_back():
        page.evaluate("import('/js/store.js').then((s) => s.emit('danbooru'))")

    # the character box takes no part in the press, so its tags are redrawn only by the lookup
    other_mark = """() => { const ed = [...document.querySelectorAll('.workbench .prompt-editor')].find((e) => e.textContent.includes('freckles'));
      const c = ed && ed.querySelector('.chips > .chip'); if (c) c.__mark = 1; return !!c; }"""
    other_kept = """() => { const ed = [...document.querySelectorAll('.workbench .prompt-editor')].find((e) => e.textContent.includes('freckles'));
      return !!(ed && ed.querySelector('.chips > .chip').__mark); }"""
    marked = page.evaluate(other_mark)
    seen = {}

    def lookup_back_and_look():
        lookup_back()
        page.wait_for_timeout(60)
        seen['kept'] = page.evaluate(other_kept)

    hold_release('blue eyes', during=lookup_back_and_look)
    check('a lookup coming back during the hold does not spoil the long press', bar().count() == 1 and picked() == ['blue eyes'], f'{bar().count()} {picked()}')
    check('… the redraw waits while the finger is down', marked and seen.get('kept') is True, str(seen))
    check('… and happens once the finger is done', not page.evaluate(other_kept))
    end_picking()

    # ---- typed text committed when the box loses focus waits for the held tag too ----
    add = base().locator('.chip-input')
    add.click()
    add.type('sunset')
    page.wait_for_timeout(100)

    def blur_now():
        page.evaluate("document.activeElement && document.activeElement.blur()")

    hold_release('school uniform', during=blur_now)
    check('text left in the add box does not spoil a long press on a tag', bar().count() == 1 and picked() == ['school uniform'], f'{bar().count()} {picked()}')
    end_picking()
    page.wait_for_timeout(300)
    check('… and is added once the finger is done', prompt().endswith('sunset') and prompt().count('sunset') == 1, prompt())
    seed()

    # ---- a box taken down while a tag is held (the prompt replaced, e.g. by 读图) does nothing afterwards ----
    def replace_prompt():
        page.evaluate("import('/js/store.js').then((s) => s.replaceDraft({ ...s.state.draft, prompt: 'one, two, three' }))")

    b3 = buzz()
    hold_release('outdoors', during=replace_prompt)
    check('a box replaced during the hold: no picking bar, no buzz, the new prompt untouched',
          page.locator('.tag-sel-bar').count() == 0 and buzz() == b3 and prompt() == 'one, two, three' and page.locator('.chip-ghost').count() == 0,
          f"bars={page.locator('.tag-sel-bar').count()} buzz={buzz() - b3} {prompt()}")
    seed()

    # ---- a buzz always means something happened ----
    b1 = buzz()
    hold_release('outdoors')
    check('a long press that starts picking buzzes once', buzz() == b1 + 1 and picked() == ['outdoors'], f'{buzz() - b1} {picked()}')
    page.evaluate("document.querySelector('.tag-sel-bar .sel-act').click()")  # 全选
    page.wait_for_timeout(150)
    b2 = buzz()
    b = chip('smile').bounding_box()
    touch.down(b['x'] + b['width'] - 8, b['y'] + b['height'] / 2)
    time.sleep(0.5)
    touch.up()
    page.wait_for_timeout(300)
    check('with every tag picked, pressing where a handle would be does not buzz', buzz() == b2 and page.locator('.chip-ghost').count() == 0, f'{buzz() - b2}')
    end_picking()

    # ---- leaving the app mid-drag ends the drag ----
    touch.down(*pt('smile'))
    time.sleep(0.55)
    carrying = page.locator('.chip-ghost').count()
    page.evaluate("Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange'))")
    page.wait_for_timeout(100)
    gone = page.locator('.chip-ghost').count() == 0
    page.evaluate("delete document.hidden")
    touch.up()
    page.wait_for_timeout(250)
    check('going to the background mid-drag puts the tag back', carrying == 1 and gone and prompt() == PROMPT and bar().count() == 0, f'{carrying} {gone} {prompt()}')
    hold_release('red hair')
    check('… and the next long press works', bar().count() == 1 and picked() == ['red hair'], str(picked()))
    end_picking()

    problems = page.evaluate('window.__domProblems')
    check('no array, object or null turned into text', not problems, '; '.join(problems[:5]))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
    ctx.add_init_script(GUARD)
    ctx.add_init_script(BUZZ)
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
sys.exit(1 if failed or errors else 0)
