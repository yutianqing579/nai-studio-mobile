"""Gallery selection keeps its tiles, defers redraws, and releases thumbnails."""
import base64
import functools
import http.server
import io
import json
import os
import socketserver
import sys
import threading
from pathlib import Path

from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright


WWW = Path(__file__).resolve().parents[1] / 'www'
PORT = 8810
IMAGE_COUNT = 16
TILES = '.library .grid .tile'
COUNT = '.library .sel-count'
results = []


class Quiet(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.js': 'text/javascript'}

    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


def check(name, cond, detail=''):
    results.append(bool(cond))
    suffix = f'  [{detail}]' if detail and not cond else ''
    print(('PASS ' if cond else 'FAIL ') + name + suffix)


def png(i):
    image = Image.new('RGB', (64, 96), (i * 13, 120, 200))
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Description', f'1girl, test {i}')
    meta.add_text('Comment', json.dumps({'prompt': f'1girl, test {i}', 'seed': i, 'width': 64, 'height': 96}))
    buf = io.BytesIO()
    image.save(buf, 'PNG', pnginfo=meta)
    return base64.b64encode(buf.getvalue()).decode()


TRACK_OBSERVATIONS = """(() => {
  const proto = IntersectionObserver.prototype;
  const { observe, unobserve, disconnect } = proto;
  const tracked = window.galleryObserved = new Set();
  window.galleryObserveCalls = 0;
  const targetsByObserver = new WeakMap();
  proto.observe = function (target) {
    if (target instanceof HTMLImageElement && target.dataset.id) {
      if (!targetsByObserver.has(this)) targetsByObserver.set(this, new Set());
      targetsByObserver.get(this).add(target);
      tracked.add(target);
      window.galleryObserveCalls++;
    }
    return observe.call(this, target);
  };
  proto.unobserve = function (target) {
    targetsByObserver.get(this)?.delete(target);
    tracked.delete(target);
    return unobserve.call(this, target);
  };
  proto.disconnect = function () {
    targetsByObserver.get(this)?.forEach((target) => tracked.delete(target));
    targetsByObserver.delete(this);
    return disconnect.call(this);
  };
})();"""


def press_down(page, tile):
    box = tile.bounding_box()
    page.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
    page.mouse.down()


def stamp_tiles(tiles):
    tiles.evaluate_all('(tiles) => tiles.forEach((tile) => { tile.originalGalleryTile = true; })')


def same_tiles(tiles):
    return tiles.evaluate_all('(tiles) => tiles.filter((tile) => tile.originalGalleryTile).length') == IMAGE_COUNT


def run(page):
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    page.evaluate("""async (images) => {
      const store = await import('/js/store.js');
      for (const b64 of images) {
        await store.addImage(Uint8Array.from(atob(b64), c => c.charCodeAt(0)), { source: 'import' });
      }
    }""", [png(i) for i in range(IMAGE_COUNT)])
    page.click('.nav-item[data-tab=library]')
    page.wait_for_selector(f'{TILES} img[src]')
    tiles = page.locator(TILES)
    tile = page.locator(f'{TILES}[data-order="0"]')
    image_id = tile.get_attribute('data-id')
    count = page.locator(COUNT)
    chosen = page.locator(f'{TILES}.selected')
    checked = page.locator(f'{TILES} .tile-check .ri-checkbox-circle-fill')

    stamp_tiles(tiles)
    press_down(page, tile)
    count.wait_for()
    page.mouse.up()
    check('long press selects exactly the pressed image', count.inner_text() == '已选 1'
          and image_id and chosen.count() == 1 and chosen.get_attribute('data-id') == image_id
          and checked.count() == 1)
    check('entering selection keeps all grid nodes', same_tiles(tiles))

    calls_before = page.evaluate('window.galleryObserveCalls')
    press_down(page, tile)
    before_fire = page.evaluate("""async () => {
      const store = await import('/js/store.js');
      for (let i = 0; i < 3; i++) store.emit('library', {});
      return document.querySelector('.library .sel-count').textContent;
    }""")
    page.wait_for_function(f'() => document.querySelector({json.dumps(COUNT)})?.textContent === "已选 0"')
    # Let a queued redraw run if the press incorrectly finishes at the timer.
    page.wait_for_timeout(100)
    check('events arrived before the long press fired', before_fire == '已选 1', before_fire)
    check('long press deselects on the live tile while still held', same_tiles(tiles)
          and count.inner_text() == '已选 0' and chosen.count() == 0 and checked.count() == 0
          and tile.locator('.tile-check .ri-checkbox-blank-circle-line').count() == 1)
    page.mouse.up()
    page.wait_for_function(f'() => window.galleryObserveCalls > {calls_before}')
    check('three events redraw once after release', page.evaluate('window.galleryObserveCalls') == calls_before + IMAGE_COUNT
          and not same_tiles(tiles) and count.inner_text() == '已选 0'
          and chosen.count() == 0 and checked.count() == 0)

    tile.click()
    check('tapping in selection mode shows a checked tile', count.inner_text() == '已选 1' and checked.count() == 1)
    stamp_tiles(tiles)
    press_down(page, tile)
    page.locator('.library .filter-chip.active').evaluate('(chip) => chip.click()')
    check('user-initiated redraw stays immediate during a press', not same_tiles(tiles))
    page.wait_for_function(f'() => document.querySelector({json.dumps(COUNT)})?.textContent === "已选 0"')
    page.mouse.up()
    check('long press updates the replacement tile with the same ID', tile.get_attribute('data-id') == image_id
          and chosen.count() == 0 and checked.count() == 0
          and tile.locator('.tile-check .ri-checkbox-blank-circle-line').count() == 1)

    tile.click()
    stamp_tiles(tiles)
    page.locator('.library .topbar .icon-btn[title="多选"]', has=page.locator('.ri-close-line')).click()
    check('closing selection clears checkmarks in place', same_tiles(tiles)
          and count.count() == 0 and chosen.count() == 0 and page.locator(f'{TILES} .tile-check').count() == 0)

    observations = page.evaluate("""async () => {
      const store = await import('/js/store.js');
      const before = window.galleryObserveCalls;
      for (let i = 0; i < 30; i++) store.emit('library', {});
      return {
        calls: window.galleryObserveCalls - before,
        active: window.galleryObserved.size,
        detached: [...window.galleryObserved].filter((target) => !target.isConnected).length,
      };
    }""")
    check('repeated redraws release discarded thumbnail observations', observations['calls'] == 30 * IMAGE_COUNT
          and 0 < observations['active'] <= IMAGE_COUNT and observations['detached'] == 0, observations)

    shared = page.evaluate("""async () => {
      const store = await import('/js/store.js');
      const db = await import('/js/db.js');
      const id = 'test-uncached-thumb';
      await db.put('blobs', { id, png: new Blob(['thumbnail']) });
      const a = store.thumbUrl(id);
      const b = store.thumbUrl(id);
      const [first, second] = await Promise.all([a, b]);
      return a === b && first.startsWith('blob:') && first === second && first === await store.thumbUrl(id);
    }""")
    check('concurrent thumbnail loads share one promise and URL', shared)

    page.evaluate("""async () => {
      const store = await import('/js/store.js');
      await store.updateImages(store.state.images.map((image) => image.id), { trashed: true });
    }""")
    check('the empty gallery releases the remaining observations', tiles.count() == 0
          and page.evaluate('window.galleryObserved.size') == 0)


def main():
    socketserver.ThreadingTCPServer.allow_reuse_address = True
    handler = functools.partial(Quiet, directory=str(WWW))
    with socketserver.ThreadingTCPServer(('127.0.0.1', PORT), handler) as server:
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
                page = browser.new_page(viewport={'width': 390, 'height': 844}, is_mobile=True, has_touch=True, locale='zh-CN')
                page.add_init_script(TRACK_OBSERVATIONS)
                errors = []
                page.on('pageerror', lambda error: errors.append(str(error)))
                run(page)
                check('no page errors', not errors, errors)
                browser.close()
        except Exception as error:
            check('test ran to completion', False, f'{type(error).__name__}: {error}')
        finally:
            server.shutdown()

    print(f'{sum(results)}/{len(results)} passed')
    return 0 if all(results) else 1


if __name__ == '__main__':
    sys.exit(main())
