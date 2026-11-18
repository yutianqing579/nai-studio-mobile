"""Library multi-select: entering, selecting, the action bar, trash, restore, delete forever."""
import json, threading, http.server, socketserver, functools, io, base64, os, sys
from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8795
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
    img = Image.new('RGB', (64 + i * 8, 96), (40 * i % 255, 120, 200 - 20 * i))
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Description', f'1girl, test {i}')
    meta.add_text('Comment', json.dumps({'prompt': f'1girl, test {i}', 'seed': i, 'width': 832, 'height': 1216}))
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=meta)
    return base64.b64encode(buf.getvalue()).decode()


STATE = "import('/js/store.js').then(s => s.state.images.map(i => ({ id: i.id, t: i.trashed, f: i.favorite, c: i.collections })))"


def long_press(page, locator):
    box = locator.bounding_box()
    page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
    page.mouse.down()
    page.wait_for_timeout(650)
    page.mouse.up()
    page.wait_for_timeout(250)


def bar_text(page):
    return page.locator('.library .sel-bar').inner_text()


def run(page):
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.evaluate("""async (list) => { const s = await import('/js/store.js');
      for (const b64 of list) await s.addImage(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), { source: 'import' }); }""", [png(i) for i in range(6)])
    page.click('.nav-item[data-tab=library]')
    page.wait_for_selector('.library .tile img[src]')
    page.wait_for_timeout(400)
    tiles = page.locator('.library .tile')
    check('six images shown', tiles.count() == 6, str(tiles.count()))

    # ---------- enter selection by long press ----------
    long_press(page, tiles.nth(0))
    check('long press opens the selection bar', page.locator('.library .sel-bar.show').count() == 1)
    check('long-pressed image is selected', '已选 1' in bar_text(page), bar_text(page))
    check('detail did not open on long press', page.locator('.detail-layer').count() == 0)
    page.screenshot(path=f'{OUT}/30-select.png')
    text = bar_text(page)
    check('no "[object ...]" text in the bar', '[object' not in text and 'HTML' not in text, text)
    check('bar has 4 real action buttons', page.locator('.library .sel-bar .icon-btn').count() == 4)

    # ---------- tap to add more; tap again to remove ----------
    tiles.nth(1).click()
    tiles.nth(2).click()
    tiles.nth(3).click()
    check('tapping adds to the selection', '已选 4' in bar_text(page), bar_text(page))
    tiles.nth(3).click()
    check('tapping a selected image removes it', '已选 3' in bar_text(page), bar_text(page))
    check('selected tiles are marked', page.locator('.library .tile.selected').count() == 3)

    # ---------- favorite and collection ----------
    page.locator('.library .sel-bar .icon-btn[title="收藏"]').click()
    page.wait_for_timeout(300)
    favs = [x for x in page.evaluate(STATE) if x['f']]
    check('favorite marks the 3 selected', len(favs) == 3, str(len(favs)))
    page.locator('.library .sel-bar .icon-btn[title="加入收藏集"]').click()
    page.click('.choice >> text=新建收藏集')
    page.fill('.sheet input.input', '测试集')
    page.click('.sheet-actions >> text=确定')
    page.wait_for_timeout(500)
    cols = [x for x in page.evaluate(STATE) if x['c']]
    check('new collection holds the 3 selected', len(cols) == 3, str(len(cols)))

    # ---------- delete to trash ----------
    page.locator('.library .sel-bar .icon-btn[title="删除"]').click()
    page.wait_for_timeout(400)
    st = page.evaluate(STATE)
    check('delete moves the 3 selected to trash', sum(x['t'] for x in st) == 3, str([x['t'] for x in st]))
    check('selection mode ends after delete', page.locator('.library .sel-bar.show').count() == 0)
    check('three images left in 全部', page.locator('.library .tile').count() == 3, str(page.locator('.library .tile').count()))

    # ---------- back button leaves selection mode ----------
    long_press(page, page.locator('.library .tile').first)
    check('selection mode again', page.locator('.library .sel-bar.show').count() == 1)
    page.evaluate('window.__onBack()')
    page.wait_for_timeout(250)
    check('back button leaves selection without deleting', page.locator('.library .sel-bar.show').count() == 0 and page.locator('.library .tile').count() == 3)

    # ---------- trash: restore and delete forever ----------
    page.click('.library .filter-chip >> text=回收站')
    page.wait_for_timeout(400)
    check('trash shows 3', page.locator('.library .tile').count() == 3)
    page.locator('.library .topbar .icon-btn[title="多选"]').click()
    page.locator('.library .tile').nth(0).click()
    page.screenshot(path=f'{OUT}/31-trash-select.png')
    text = bar_text(page)
    check('trash bar shows restore and delete forever', '恢复' in text and '彻底删除' in text and '[object' not in text, text)
    page.click('.library .sel-bar >> text=恢复')
    page.wait_for_timeout(400)
    check('restore brings one back', sum(x['t'] for x in page.evaluate(STATE)) == 2)
    page.locator('.library .topbar .icon-btn[title="多选"]').click()
    page.locator('.library .tile').nth(0).click()
    page.locator('.library .tile').nth(1).click()
    page.click('.library .sel-bar >> text=彻底删除')
    page.wait_for_selector('.sheet-actions >> text=删除')
    page.click('.sheet-actions >> text=删除')
    page.wait_for_timeout(500)
    st = page.evaluate(STATE)
    check('delete forever removes the records', len(st) == 4 and not any(x['t'] for x in st), str(len(st)))
    left = page.evaluate("import('/js/db.js').then(async d => (await d.all('blobs')).filter(b => b.id.startsWith('img_')).length)")
    check('and their image data', left == 4, str(left))
    check('trash is empty now', page.locator('.library .tile').count() == 0)

    # ---------- save to gallery from selection ----------
    page.click('.library .filter-chip >> text=全部')
    page.wait_for_timeout(300)
    page.locator('.library .topbar .icon-btn[title="多选"]').click()
    page.locator('.library .tile').nth(0).click()
    page.locator('.library .tile').nth(1).click()
    with page.expect_download() as dl:
        page.locator('.library .sel-bar .icon-btn[title="保存到相册"]').click()
    check('save works from selection', dl.value.suggested_filename.endswith('.png'))
    page.wait_for_timeout(600)

    problems = page.evaluate('window.__domProblems')
    check('no array or object turned into text anywhere', not problems, '; '.join(problems[:5]))
    check('no "[object" text on screen', '[object' not in page.evaluate('document.body.innerText'))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN', accept_downloads=True)
    ctx.add_init_script(GUARD)
    page = ctx.new_page()
    page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type == 'error' else None)
    page.on('response', lambda r: errors.append(f'404 {r.url}') if r.status == 404 else None)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    try:
        run(page)
    except Exception as ex:
        print('CRASH', ex.__class__.__name__, str(ex)[:600])
        page.screenshot(path=f'{OUT}/fail.png')
        results.append(('crash', False))
    browser.close()
srv.shutdown()
print('ERRORS', errors)
failed = [n for n, ok in results if not ok]
print(f'{len(results) - len(failed)}/{len(results)} passed', 'FAILED: ' + ', '.join(failed) if failed else '')
sys.exit(1 if failed or errors else 0)
