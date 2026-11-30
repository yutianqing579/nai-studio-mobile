"""v1.3 checks: per-box text/tag mode, library order, prompt packs and drag-to-pack,
scroll-safe sliders, themes and background picture. Touch input is real CDP touch events."""
import json, threading, http.server, socketserver, functools, io, base64, os, sys, time
from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8797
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


def png(i, w, hgt):
    img = Image.new('RGB', (w, hgt), ((37 * i) % 255, (91 * i) % 255, 160))
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Description', f'1girl, number {i}')
    meta.add_text('Comment', json.dumps({'prompt': f'1girl, number {i}', 'seed': i, 'width': 832, 'height': 1216, 'uc': 'lowres'}))
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=meta)
    return base64.b64encode(buf.getvalue()).decode()


DRAFT = "import('/js/store.js').then(s => JSON.parse(JSON.stringify(s.state.draft)))"


class Touch:
    def __init__(self, page):
        self.cdp = page.context.new_cdp_session(page)

    def ev(self, kind, pts):
        self.cdp.send('Input.dispatchTouchEvent', {'type': kind, 'touchPoints': [{'x': x, 'y': y, 'id': i + 1} for i, (x, y) in enumerate(pts)]})

    def swipe(self, x0, y0, x1, y1, steps=10, hold=0.0, pause=0.016):
        self.ev('touchStart', [(x0, y0)])
        if hold:
            time.sleep(hold)
        for k in range(1, steps + 1):
            self.ev('touchMove', [(x0 + (x1 - x0) * k / steps, y0 + (y1 - y0) * k / steps)])
            time.sleep(pause)
        self.ev('touchEnd', [])

    def tap(self, x, y):
        self.ev('touchStart', [(x, y)])
        time.sleep(0.05)
        self.ev('touchEnd', [])


def center(box):
    return box['x'] + box['width'] / 2, box['y'] + box['height'] / 2


def run(page):
    touch = Touch(page)
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.evaluate("""async () => { const s = await import('/js/store.js');
      await s.saveSettings({ token: 'pst-test', confirmCost: false });
      s.replaceDraft({ ...s.state.draft, prompt: '1girl, smile, long hair', negative: 'lowres, bad hands',
        characters: [{ id: 'cA', name: '红发', prompt: 'red hair, ponytail', negative: 'hat', pos: 'B3', enabled: true },
                     { id: 'cB', name: '银发', prompt: 'grey hair, glasses', negative: '', pos: 'D3', enabled: true }] }); }""")
    page.wait_for_timeout(500)

    # ============ 1. each prompt box keeps its own text / tag mode ============
    def modes():
        return page.evaluate("""() => [...document.querySelectorAll('.workbench .prompt-editor')].map(e => ({
          title: e.querySelector('.pe-title').textContent, text: !!e.querySelector(':scope > .pe-body > textarea') }))""")
    before = modes()
    check('all boxes start as tags', not any(m['text'] for m in before) and len(before) == 6, str(before))
    page.locator('.workbench .prompt-editor').first.locator('.pe-tools .icon-btn[title="切换为文本"]').click()
    page.wait_for_timeout(200)
    after = modes()
    check('switching the positive box changes only that box', after[0]['text'] and not any(m['text'] for m in after[1:]), str(after))
    neg = page.locator('.workbench .prompt-editor', has=page.locator('.pe-title', has_text='负面提示词'))
    neg.locator('.pe-tools .icon-btn[title="切换为文本"]').click()
    page.wait_for_timeout(200)
    m2 = {m['title']: m['text'] for m in modes()}
    check('negative switched on its own, characters untouched', m2.get('负面提示词+ 重度预设') or [v for k, v in m2.items() if k.startswith('负面提示词')][0], str(m2))
    check('characters and their negatives still tags', not any(m['text'] for m in modes() if not m['title'].startswith('负面提示词') and m['title'] != '提示词'), str(modes()))
    page.locator('.workbench .prompt-editor textarea').first.fill('1girl, smile, long hair, blue eyes')
    page.wait_for_timeout(400)
    check('typing in text mode still updates the draft', page.evaluate(DRAFT)['prompt'].endswith('blue eyes'))
    page.reload()
    page.wait_for_selector('.bottom-nav')
    page.wait_for_timeout(600)
    r = modes()
    check('modes are remembered after restart', r[0]['text'] and [m for m in r if m['title'].startswith('负面提示词')][0]['text'] and not any(m['text'] for m in r if m['title'] in ('红发', '银发')), str(r))
    page.click('.nav-item[data-tab=settings]')
    page.locator('.settings .field', has_text='提示词默认显示').locator('.seg button', has_text='文本').click()
    page.locator('.settings .field', has_text='提示词默认显示').locator('.seg button', has_text='Tag').click()
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(300)
    check('changing the default resets every box', not any(m['text'] for m in modes()), str(modes()))

    # ============ 4. scroll-safe sliders ============
    page.locator('.workbench .scroll').evaluate('e => e.scrollTo(0, 99999)')
    page.wait_for_timeout(300)
    cfg_field = page.locator('.workbench .field', has=page.locator('label', has_text='提示词引导'))
    track = cfg_field.locator('.sl-track')
    track.scroll_into_view_if_needed()
    page.locator('.workbench .scroll').evaluate('e => e.scrollBy(0, -120)')
    page.wait_for_timeout(200)
    scale0 = page.evaluate(DRAFT)['scale']
    top0 = page.locator('.workbench .scroll').evaluate('e => e.scrollTop')
    x, y = center(track.bounding_box())
    touch.swipe(x - 30, y, x - 10, y - 220, steps=14)  # a scroll gesture that starts on the slider, slightly diagonal
    page.wait_for_timeout(500)
    top1 = page.locator('.workbench .scroll').evaluate('e => e.scrollTop')
    check('vertical swipe over a slider scrolls the page', top1 > top0 + 60, f'{top0} -> {top1}')
    check('… and does not change the value', page.evaluate(DRAFT)['scale'] == scale0, f"{scale0} -> {page.evaluate(DRAFT)['scale']}")
    track.scroll_into_view_if_needed()
    page.wait_for_timeout(200)
    x, y = center(track.bounding_box())
    touch.tap(x + 80, y)
    page.wait_for_timeout(300)
    check('a tap on the track changes nothing', page.evaluate(DRAFT)['scale'] == scale0)
    rx, ry = center(cfg_field.locator('.sl-track').bounding_box())
    touch.swipe(rx, ry, rx + 60, ry + 4, steps=8)
    page.wait_for_timeout(400)
    scale1 = page.evaluate(DRAFT)['scale']
    check('a sideways drag changes the value', scale1 > scale0, f'{scale0} -> {scale1}')
    cfg_field = page.locator('.workbench .field', has=page.locator('label', has_text='提示词引导'))
    cfg_field.locator('.sl-step[aria-label="减小"]').click()
    page.wait_for_timeout(300)
    check('minus button steps by 0.1', abs(page.evaluate(DRAFT)['scale'] - (scale1 - 0.1)) < 1e-6, str(page.evaluate(DRAFT)['scale']))
    page.locator('.workbench .field', has=page.locator('label', has_text='提示词引导')).locator('button.slider-value').click()
    page.fill('.sheet input.input', '6.3')
    page.click('.sheet-actions >> text=确定')
    page.wait_for_timeout(300)
    check('tapping the value lets you type it', page.evaluate(DRAFT)['scale'] == 6.3, str(page.evaluate(DRAFT)['scale']))
    steps_field = page.locator('.workbench .field', has=page.locator('label', has_text='步数'))
    steps_field.locator('button.slider-value').click()
    page.fill('.sheet input.input', '99')
    page.click('.sheet-actions >> text=确定')
    page.wait_for_timeout(300)
    check('typed values are clamped to the range', page.evaluate(DRAFT)['steps'] == 50, str(page.evaluate(DRAFT)['steps']))
    page.screenshot(path=f'{OUT}/40-sliders.png')
    page.locator('.workbench .scroll').evaluate('e => e.scrollTo(0, 0)')

    # ============ 3. packs ============
    page.click('.workbench .topbar .icon-btn[title="打包存为组合"]')
    page.wait_for_selector('.check-row')
    rows = page.locator('.sheet .check-row')
    labels = rows.evaluate_all('els => els.map(e => e.querySelector(".check-label").textContent + "|" + e.classList.contains("on"))')
    check('save dialog lists every part, params off by default', labels == ['正面提示词|true', '负面提示词|true', '角色：红发|true', '角色：银发|true', '参数|false'], str(labels))
    page.screenshot(path=f'{OUT}/41-pack-save.png')
    page.locator('.sheet .check-row', has_text='角色：银发').click()
    page.locator('.sheet .check-row', has_text='参数').click()
    page.fill('.sheet .pack-form input.input', '红发少女套装')
    page.click('.sheet-actions >> text=保存')
    page.wait_for_timeout(400)
    pk = page.evaluate("import('/js/store.js').then(s => s.state.materials.find(m => m.kind === 'pack'))")
    check('pack saved with the chosen parts', pk and pk['name'] == '红发少女套装' and pk['prompt'].endswith('blue eyes') and pk['negative'] == 'lowres, bad hands' and [c['name'] for c in pk['characters']] == ['红发'] and pk['params']['steps'] == 50, json.dumps(pk, ensure_ascii=False)[:300])

    # apply: replace prompt + params, append character
    page.evaluate("import('/js/store.js').then(s => s.replaceDraft({ ...s.state.draft, prompt: 'scenery', negative: 'blurry', steps: 23, characters: [] }))")
    page.click('.nav-item[data-tab=materials]')
    page.click('.materials .seg button:has-text("组合")')
    page.click('.mat-row:has-text("红发少女套装")')
    page.click('.choice >> text=用到工作台')
    page.wait_for_selector('.sheet .check-row')
    page.locator('.sheet .check-row', has_text='负面提示词').click()   # leave the negative as it is
    page.locator('.sheet .seg button', has_text='替换').click()
    page.screenshot(path=f'{OUT}/42-pack-apply.png')
    page.click('.sheet-actions >> text=用到工作台')
    page.wait_for_timeout(500)
    d = page.evaluate(DRAFT)
    check('apply replaced the prompt', d['prompt'] == pk['prompt'], d['prompt'])
    check('apply skipped the unticked negative', d['negative'] == 'blurry', d['negative'])
    check('apply added the character and the params', [c['name'] for c in d['characters']] == ['红发'] and d['steps'] == 50, str(d['steps']))
    check('apply switched to the workbench', page.locator('.view.workbench.active').count() == 1)

    # append mode skips duplicates
    page.click('.nav-item[data-tab=materials]')
    page.click('.mat-row:has-text("红发少女套装")')
    page.click('.choice >> text=用到工作台')
    page.wait_for_selector('.sheet .check-row')
    for lab in ['角色：红发', '参数']:
        page.locator('.sheet .check-row', has_text=lab).click()
    page.click('.sheet-actions >> text=用到工作台')
    page.wait_for_timeout(400)
    d = page.evaluate(DRAFT)
    check('append mode adds only what is missing', d['prompt'] == pk['prompt'] and d['negative'] == 'blurry, lowres, bad hands' and len(d['characters']) == 1, d['negative'])

    # ---- drag a snippet and a character into packs ----
    page.evaluate("""async () => { const s = await import('/js/store.js');
      await s.saveMaterial({ kind: 'snippet', name: '日落海边', text: 'sunset, beach, ocean' });
      await s.saveMaterial({ kind: 'character', name: '猫耳女仆', text: 'cat ears, maid', negative: 'dog ears' }); }""")
    page.click('.nav-item[data-tab=materials]')
    page.click('.materials .seg button:has-text("片段")')
    page.wait_for_selector('.mat-row:has-text("日落海边")')
    row = page.locator('.mat-row', has_text='日落海边')
    sx, sy = center(row.bounding_box())
    touch.ev('touchStart', [(sx, sy)])
    time.sleep(0.6)
    page.wait_for_timeout(50)
    check('long press shows the pack targets', page.locator('.drop-bar.show').count() == 1)
    target = page.locator('.drop-target', has_text='红发少女套装')
    tx, ty = center(target.bounding_box())
    top_before = page.locator('.materials .scroll').evaluate('e => e.scrollTop')
    for k in range(1, 13):
        touch.ev('touchMove', [(sx + (tx - sx) * k / 12, sy + (ty - sy) * k / 12)])
        time.sleep(0.02)
    page.wait_for_timeout(100)
    check('the target lights up under the finger', 'over' in target.get_attribute('class'))
    page.screenshot(path=f'{OUT}/43-drag.png')
    touch.ev('touchEnd', [])
    page.wait_for_selector('.choice >> text=负面提示词')
    check('the list did not scroll while dragging', page.locator('.materials .scroll').evaluate('e => e.scrollTop') == top_before)
    page.click('.choice >> text=正面提示词')
    page.wait_for_timeout(400)
    pk2 = page.evaluate("import('/js/store.js').then(s => s.state.materials.find(m => m.name === '红发少女套装'))")
    check('dropped snippet joined the pack prompt', pk2['prompt'].endswith('sunset, beach, ocean'), pk2['prompt'])
    check('drop did not open the snippet menu', page.locator('.sheet-layer').count() == 0)

    page.click('.materials .seg button:has-text("角色")')
    row = page.locator('.mat-row', has_text='猫耳女仆')
    sx, sy = center(row.bounding_box())
    touch.ev('touchStart', [(sx, sy)])
    time.sleep(0.6)
    page.wait_for_timeout(50)
    nx, ny = center(page.locator('.drop-target.new').bounding_box())
    for k in range(1, 11):
        touch.ev('touchMove', [(sx + (nx - sx) * k / 10, sy + (ny - sy) * k / 10)])
        time.sleep(0.02)
    touch.ev('touchEnd', [])
    page.wait_for_timeout(500)
    newp = page.evaluate("import('/js/store.js').then(s => s.state.materials.filter(m => m.kind === 'pack').map(m => ({ n: m.name, c: m.characters })))")
    check('dropping on 新建组合 makes a pack holding the character', any(p['n'] == '猫耳女仆' and p['c'][0]['prompt'] == 'cat ears, maid' and p['c'][0]['negative'] == 'dog ears' for p in newp), str(newp))

    # a quick swipe over the list is a scroll, not a drag
    page.evaluate("""async () => { const s = await import('/js/store.js'); for (let i = 0; i < 14; i++) await s.saveMaterial({ kind: 'character', name: '路人' + i, text: 'extra ' + i }); }""")
    page.wait_for_timeout(300)
    row = page.locator('.mat-row').nth(2)
    sx, sy = center(row.bounding_box())
    t0 = page.locator('.materials .scroll').evaluate('e => e.scrollTop')
    touch.swipe(sx, sy + 120, sx, sy - 160, steps=12)
    page.wait_for_timeout(700)
    check('swiping the list scrolls and starts no drag', page.locator('.materials .scroll').evaluate('e => e.scrollTop') > t0 + 40 and page.locator('.drop-bar.show').count() == 0 and page.locator('.sheet-layer').count() == 0)
    page.locator('.materials .scroll').evaluate('e => e.scrollTo(0, 0)')
    page.wait_for_timeout(200)
    page.click('.mat-row:has-text("猫耳女仆")')
    check('a plain tap still opens the menu', page.locator('.choice:has-text("放进组合")').count() == 1)
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(300)

    # ============ 2. library order ============
    imgs = [png(i, 64 + (i % 3) * 32, 96 + (i * 7 % 5) * 24) for i in range(70)]
    page.evaluate("""async (list) => { const s = await import('/js/store.js');
      for (let i = 0; i < list.length; i++) { await s.addImage(Uint8Array.from(atob(list[i]), c => c.charCodeAt(0)), { source: 'import', name: 'img' + i }); } }""", imgs)
    page.click('.nav-item[data-tab=library]')
    page.wait_for_timeout(800)

    def layout():
        return page.evaluate("""() => [...document.querySelectorAll('.library .tile')].map(t => { const r = t.getBoundingClientRect();
          return { order: +t.dataset.order, name: (t.closest('.masonry-col') ? [...t.parentNode.parentNode.children].indexOf(t.parentNode) : -1), x: r.left, y: r.top + document.querySelector('.library .scroll').scrollTop, id: t.querySelector('img').dataset.id }; })""")
    L = sorted(layout(), key=lambda t: t['order'])
    names = page.evaluate("import('/js/store.js').then(s => Object.fromEntries(s.state.images.map(i => [i.id, i.name])))")
    seq = [names[t['id']] for t in L[:6]]
    check('newest image is first', seq[0] == 'img69' and seq[1] == 'img68', str(seq))
    check('second image sits to the right of the first, in the top row', L[1]['x'] > L[0]['x'] + 50 and abs(L[1]['y'] - L[0]['y']) < 2, f"{L[0]} {L[1]}")
    check('tiles read row by row (tops never go back up much)', all(L[k]['y'] >= L[k - 1]['y'] - 160 for k in range(1, len(L))))
    check('first page shows 60', len(L) == 60, str(len(L)))
    pos_before = {t['id']: (round(t['x']), round(t['y'])) for t in L}
    page.locator('.library .scroll').evaluate('e => e.scrollTo(0, e.scrollHeight)')
    page.wait_for_timeout(900)
    L2 = layout()
    moved = [t['id'] for t in L2 if t['id'] in pos_before and pos_before[t['id']] != (round(t['x']), round(t['y']))]
    check('loading more adds the rest', len(L2) == 70, str(len(L2)))
    check('loading more does not move tiles already shown', not moved, f'{len(moved)} moved')
    page.locator('.library .scroll').evaluate('e => e.scrollTo(0, 0)')
    page.screenshot(path=f'{OUT}/44-library-order.png')
    page.click('.library .topbar .icon-btn[title="筛选"]')
    page.click('.choice >> text=排序')
    page.click('.choice >> text=最早的在前')
    page.wait_for_timeout(600)
    L3 = sorted(layout(), key=lambda t: t['order'])
    check('oldest-first puts the first import top-left', names[L3[0]['id']] == 'img0' and names[L3[1]['id']] == 'img1', names[L3[0]['id']])
    page.reload()
    page.wait_for_selector('.bottom-nav')
    page.click('.nav-item[data-tab=library]')
    page.wait_for_timeout(700)
    L4 = sorted(layout(), key=lambda t: t['order'])
    check('sort order is remembered', names[L4[0]['id']] == 'img0')
    page.click('.library .topbar .icon-btn[title="筛选"]')
    page.click('.choice >> text=排序')
    page.click('.choice >> text=最新的在前')
    page.wait_for_timeout(400)

    # pack from an image
    page.locator('.library .tile[data-order="0"]').click()
    page.wait_for_selector('.detail-layer.open')
    page.click('.detail-top .icon-btn[title="更多"]')
    page.click('.choice >> text=把提示词存为组合')
    page.wait_for_selector('.sheet .check-row')
    check('image pack dialog uses the image prompt', '1girl, number 69' in page.locator('.sheet .check-row', has_text='正面提示词').inner_text())
    page.click('.sheet-actions >> text=保存')
    page.wait_for_timeout(300)
    check('image pack saved', page.evaluate("import('/js/store.js').then(s => s.state.materials.some(m => m.kind === 'pack' && m.prompt === '1girl, number 69'))"))
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(300)

    # ============ 5. themes ============
    page.click('.nav-item[data-tab=settings]')
    css = lambda name: page.evaluate(f"getComputedStyle(document.documentElement).getPropertyValue('{name}').trim()")
    dark_bg = css('--bg')
    page.click('.theme-card[data-theme-id="sakura"]')
    page.wait_for_timeout(300)
    check('preset theme applies its colours', css('--bg') == '#fbf0f2' and css('--accent') == '#e0598a' and page.evaluate('document.documentElement.dataset.theme') == 'light', css('--bg'))
    page.locator('.theme-card[data-theme-id="sakura"]').scroll_into_view_if_needed()
    page.screenshot(path=f'{OUT}/45-theme-sakura.png')
    page.click('.accent-dot[data-accent="#5b9cff"]')
    page.wait_for_timeout(300)
    check('accent colour overrides the theme accent', css('--accent') == '#5b9cff' and css('--bg') == '#fbf0f2')
    page.click('.accent-dot.follow')
    page.click('.theme-card[data-theme-id="custom"]')
    page.wait_for_selector('.color-preview')
    page.fill('.sheet input.mono', '#203040')
    page.wait_for_timeout(200)
    check('custom colour previews live', css('--bg') == '#203040')
    page.click('.sheet-actions >> text=使用')
    page.wait_for_timeout(300)
    st = page.evaluate("import('/js/store.js').then(s => s.state.settings)")
    check('custom colour saved; dark text picked for a dark colour', st['theme'] == 'custom' and st['customBg'] == '#203040' and page.evaluate('document.documentElement.dataset.theme') == 'dark')
    page.click('.theme-card[data-theme-id="custom"]')
    page.fill('.sheet input.mono', '#ffeedd')
    page.wait_for_timeout(150)
    page.click('.sheet-actions >> text=取消')
    page.wait_for_timeout(300)
    check('cancel restores the saved colour', css('--bg') == '#203040', css('--bg'))
    # background picture
    pic = Image.new('RGB', (900, 1600))
    for yy in range(0, 1600, 100):
        Image.Image.paste(pic, (int(255 * yy / 1600), 120, 200), (0, yy, 900, yy + 100))
    pic.save('/tmp/bg.jpg', quality=85)
    with page.expect_file_chooser() as fc:
        page.click('button:has-text("从手机选一张图片")')
    fc.value.set_files('/tmp/bg.jpg')
    page.wait_for_timeout(1500)
    check('background picture turns on', page.evaluate("document.documentElement.classList.contains('has-bg')") and 'blob:' in page.evaluate("document.querySelector('#bg-layer .bg-img').style.backgroundImage"))
    dim = page.locator('.settings .field-row:has(label:text-is("遮罩浓度"))').locator('xpath=..')
    dim.locator('.sl-step[aria-label="增大"]').click()
    page.wait_for_timeout(300)
    check('dim slider changes the overlay', page.evaluate("document.querySelector('#bg-layer .bg-dim').style.opacity") == '0.6', page.evaluate("document.querySelector('#bg-layer .bg-dim').style.opacity"))
    page.click('.nav-item[data-tab=workbench]')
    page.wait_for_timeout(400)
    page.screenshot(path=f'{OUT}/46-bg-workbench.png')
    page.reload()
    page.wait_for_selector('.bottom-nav')
    page.wait_for_timeout(800)
    check('theme and picture survive a restart', css('--bg') == '#203040' and page.evaluate("document.documentElement.classList.contains('has-bg')"))
    page.click('.nav-item[data-tab=settings]')
    page.click('.settings button:has-text("移除")')
    page.wait_for_timeout(400)
    page.click('.theme-card[data-theme-id="dark"]')
    page.wait_for_timeout(300)
    check('back to the default dark theme', css('--bg') == dark_bg and not page.evaluate("document.documentElement.classList.contains('has-bg')") and page.evaluate("document.documentElement.style.getPropertyValue('--bg')") == '')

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
