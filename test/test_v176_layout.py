"""v1.7.6 checks: nothing is pushed off a narrow phone screen.
- the row of buttons under a freshly generated picture (回到提示词 / 固定 Seed / 局部重绘 / 修图 / 查看) keeps every
  button whole, even with a ten-digit seed on a 320 px wide phone;
- the dictionary suggestions under the "add a tag" box stay inside the screen when that box sits at the right edge
  of the tag row, and long tags and translations wrap instead of running off.
Each check runs at several phone widths. Below 320 px (no real phone is that narrow) only these two parts are
  checked: the top bar's Anlas button sticks out there by 2 px, which is older and unrelated."""
import base64, functools, http.server, io, json, os, socketserver, sys, threading
from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.environ.get('WWW') or os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8814
GUARD = open(os.path.join(HERE, 'dom_guard.js'), encoding='utf8').read()
WIDTHS = [260, 320, 360, 390, 412]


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


def png_b64(seed):
    img = Image.new('RGB', (832, 1216), (120, 90, 160))
    meta = PngImagePlugin.PngInfo()
    prompt = '1girl, long hair, smile'
    meta.add_text('Description', prompt)
    meta.add_text('Comment', json.dumps({'prompt': prompt, 'uc': 'lowres', 'seed': seed, 'steps': 28, 'scale': 5, 'sampler': 'k_euler', 'width': 832, 'height': 1216}))
    b = io.BytesIO()
    img.save(b, 'PNG', pnginfo=meta)
    return base64.b64encode(b.getvalue()).decode()


# a button counts as whole when its icon box lies inside the visible part of the stage card
STAGE_ROW = """() => {
  const card = document.querySelector('.workbench .stage-meta').closest('.stage-card') || document.querySelector('.workbench .stage-meta').parentElement;
  const c = card.getBoundingClientRect();
  const btns = [...document.querySelectorAll('.workbench .stage-meta .icon-btn')];
  const cut = btns.filter((b) => { const r = b.getBoundingClientRect(); return r.left < c.left - 0.5 || r.right > c.right + 0.5 || r.right > innerWidth + 0.5 || r.width < 30; })
    .map((b) => b.title + ' ' + Math.round(b.getBoundingClientRect().left) + '-' + Math.round(b.getBoundingClientRect().right));
  const meta = document.querySelector('.workbench .stage-meta');
  const texts = [...meta.querySelectorAll(':scope > span')].map((s) => ({ t: s.textContent, clipped: s.scrollWidth > s.clientWidth + 1 }));
  return { n: btns.length, cut, card: [Math.round(c.left), Math.round(c.right)], texts, overflow: document.documentElement.scrollWidth > innerWidth };
}"""

AC_BOX = """() => {
  const list = document.querySelector('.workbench .ac-list.show');
  if (!list) return null;
  const r = list.getBoundingClientRect();
  const items = [...list.querySelectorAll('.ac-item')];
  const spill = items.flatMap((it) => [...it.children]).filter((s) => { const q = s.getBoundingClientRect(); return q.right > innerWidth + 0.5 || q.left < -0.5 || s.scrollWidth > s.clientWidth + 1; })
    .map((s) => s.textContent.slice(0, 30));
  return { left: Math.round(r.left), right: Math.round(r.right), vw: innerWidth, n: items.length, spill, overflow: document.documentElement.scrollWidth > innerWidth };
}"""


def run(page, width):
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.evaluate("""async (b) => { const s = await import('/js/store.js');
      await s.saveSettings({ promptMode: 'chips', showTranslation: true, danbooru: false, hintSwipePick: true, hintGripMove: true });
      const bytes = Uint8Array.from(atob(b), (c) => c.charCodeAt(0));
      const rec = await s.addImage(bytes, { source: 'generate' });
      s.setStage(rec.id); }""", png_b64(4294967295))
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_selector('.workbench .stage-meta .icon-btn')
    page.wait_for_timeout(300)

    st = page.evaluate(STAGE_ROW)
    check(f'[{width}px] every button under the picture is whole ({st["n"]} buttons)', st['n'] >= 5 and not st['cut'] and (not st['overflow'] or width < 320), str(st))
    check(f'[{width}px] … and the size and the whole seed are still readable', all(not t['clipped'] for t in st['texts']) and any('4294967295' in t['t'] for t in st['texts']), str(st['texts']))
    page.locator('.workbench .stage-card').first.screenshot(path=f'{OUT}/176-stage-{width}.png')

    # tags that fill the row so the add box starts near the right edge, then a long suggestion
    for prompt in ('alpha, beta, gamma, delta, epsilon, zeta', 'masterpiece, best quality, 1girl, solo', 'a, b, c, d'):
        page.evaluate("""async (p) => { const s = await import('/js/store.js'); s.replaceDraft({ ...s.state.draft, prompt: p }); }""", prompt)
        page.wait_for_timeout(250)
        add = page.locator('.workbench .prompt-editor').first.locator('.chip-input')
        add.scroll_into_view_if_needed()
        box = add.bounding_box()
        add.click()
        add.type('school')
        page.wait_for_timeout(350)
        ac = page.evaluate(AC_BOX)
        where = f'add box at x={round(box["x"])}–{round(box["x"] + box["width"])}'
        check(f'[{width}px] suggestions stay on screen ({where})', ac and ac['n'] > 0 and ac['left'] >= 0 and ac['right'] <= ac['vw'] and (not ac['overflow'] or width < 320), str(ac))
        check(f'[{width}px] … no tag or translation runs off ({where})', ac and not ac['spill'], str(ac and ac['spill']))
        if prompt.startswith('alpha'):
            page.screenshot(path=f'{OUT}/176-suggest-{width}.png')
        add.fill('')
        page.evaluate('document.activeElement.blur()')
        page.wait_for_timeout(250)

    # a one-word tag is never broken in the middle, even next to a long translation
    page.evaluate("""async () => { const s = await import('/js/store.js'); s.replaceDraft({ ...s.state.draft, prompt: 'alpha, beta, gamma, delta, epsilon, zeta' }); }""")
    page.wait_for_timeout(250)
    add = page.locator('.workbench .prompt-editor').first.locator('.chip-input')
    add.click()
    add.type('smile')
    page.wait_for_timeout(350)
    broken = page.evaluate("""() => [...document.querySelectorAll('.workbench .ac-list.show .ac-tag')]
      .filter((s) => !/\\s/.test(s.textContent.trim()) && s.textContent.trim().length <= 12)
      .filter((s) => s.getBoundingClientRect().height > parseFloat(getComputedStyle(s).lineHeight || '20') * 1.5 || s.getBoundingClientRect().height > 30)
      .map((s) => s.textContent)""")
    check(f'[{width}px] short one-word tags stay on one line', not broken, str(broken))
    add.fill('')
    page.evaluate('document.activeElement.blur()')
    page.wait_for_timeout(250)

    # a suggestion is still picked by a tap
    page.evaluate("""async () => { const s = await import('/js/store.js'); s.replaceDraft({ ...s.state.draft, prompt: 'alpha, beta, gamma, delta, epsilon, zeta' }); }""")
    page.wait_for_timeout(250)
    add = page.locator('.workbench .prompt-editor').first.locator('.chip-input')
    add.click()
    add.type('school unif')
    page.wait_for_timeout(350)
    page.locator('.workbench .ac-list.show .ac-item').first.tap()
    page.wait_for_timeout(300)
    prompt = page.evaluate("import('/js/store.js').then((s) => s.state.draft.prompt)")
    check(f'[{width}px] tapping a suggestion still adds it', prompt.startswith('alpha') and 'school' in prompt.split(',')[-1], prompt)

    problems = page.evaluate('window.__domProblems')
    check(f'[{width}px] no array, object or null turned into text', not problems, '; '.join(problems[:5]))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    for width in WIDTHS:
        ctx = browser.new_context(viewport={'width': width, 'height': 780}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
        ctx.add_init_script(GUARD)
        page = ctx.new_page()
        page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type == 'error' else None)
        page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
        sub = json.dumps({'tier': 3, 'active': True, 'trainingStepsLeft': {'fixedTrainingStepsLeft': 5000, 'purchasedTrainingSteps': 0}})
        page.route('https://api.novelai.net/**', lambda r: r.fulfill(status=200, headers={'content-type': 'application/json', 'access-control-allow-origin': '*'}, body=sub))
        try:
            run(page, width)
        except Exception as ex:
            import traceback
            traceback.print_exc()
            page.screenshot(path=f'{OUT}/fail-176-{width}.png')
            results.append((f'crash at {width}px', False))
        ctx.close()
    browser.close()
srv.shutdown()
print('ERRORS', errors)
failed = [n for n, ok in results if not ok]
print(f'{len(results) - len(failed)}/{len(results)} passed', 'FAILED: ' + ', '.join(failed) if failed else '')
sys.exit(1 if failed or errors else 0)
