"""Heavy generation memory, ObjectURL lifecycle, storage deduplication, and asset integrity checks."""
import base64
import functools
import http.server
import io
import json
import os
import socketserver
import sys
import threading
import time
from pathlib import Path

from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright

WWW = Path(__file__).resolve().parents[1] / 'www'
PORT = 8819
CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': '*',
    'access-control-allow-methods': '*',
}
results = []


class Quiet(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map, '.js': 'text/javascript'}

    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


def check(name, cond, detail=''):
    results.append((name, bool(cond)))
    suffix = f'  [{detail}]' if detail and not cond else ''
    print(('PASS ' if cond else 'FAIL ') + name + suffix)


def make_png(prompt='1girl, long_hair, smile', seed=1, width=512, height=768, extra_comment=None):
    img = Image.new('RGB', (width, height), ((seed * 37) % 255, 110, 180))
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Description', prompt)
    meta.add_text('Software', 'NovelAI')
    meta.add_text('Source', 'NovelAI Diffusion V4.5 4BDE2A90')
    comment = {'prompt': prompt, 'uc': 'lowres', 'seed': seed, 'steps': 28, 'scale': 5, 'sampler': 'k_euler_ancestral', 'width': width, 'height': height}
    if extra_comment:
        comment.update(extra_comment)
    meta.add_text('Comment', json.dumps(comment))
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=meta)
    return buf.getvalue()


BASE_PNG_B64 = base64.b64encode(make_png()).decode()
INTERMEDIATE_PAD = 'A' * 32768
gen_counter = 0


def handle(route, request):
    global gen_counter
    if request.method == 'OPTIONS':
        return route.fulfill(status=204, headers=CORS)
    url = request.url
    if 'subscription' in url:
        return route.fulfill(
            status=200,
            headers={**CORS, 'content-type': 'application/json'},
            body=json.dumps({'tier': 3, 'active': True, 'trainingStepsLeft': {'fixedTrainingStepsLeft': 9999, 'purchasedTrainingSteps': 0}}),
        )
    body = json.loads(request.post_data or '{}')
    gen_counter += 1
    params = body.get('parameters', {})
    png = make_png(params.get('prompt', '1girl'), params.get('seed', gen_counter), 256, 384, {'v4_prompt': params.get('v4_prompt')})
    sse = (
        f'event: intermediate\ndata: {{"event_type":"intermediate","step_ix":1,"image":"{INTERMEDIATE_PAD}"}}\n\n'
        f'event: intermediate\ndata: {{"event_type":"intermediate","step_ix":2,"image":"{INTERMEDIATE_PAD}"}}\n\n'
        + 'event: final\ndata: '
        + json.dumps({'event_type': 'final', 'image': base64.b64encode(png).decode()})
        + '\n\n'
    )
    return route.fulfill(status=200, headers={**CORS, 'content-type': 'text/event-stream'}, body=sse)


INSTRUMENT = """(() => {
  const stats = window.__memStats = {
    bitmapsCreated: 0,
    bitmapsClosed: 0,
    liveUrls: new Set(),
    urlsCreated: 0,
    urlsRevoked: 0,
    resizeAdded: 0,
    resizeRemoved: 0,
  };
  const origCIB = window.createImageBitmap.bind(window);
  window.createImageBitmap = async function (...args) {
    const bmp = await origCIB(...args);
    stats.bitmapsCreated++;
    const origClose = bmp.close?.bind(bmp);
    if (origClose) {
      let closed = false;
      bmp.close = function () {
        if (!closed) {
          closed = true;
          stats.bitmapsClosed++;
        }
        return origClose();
      };
    }
    return bmp;
  };
  const origCreateUrl = URL.createObjectURL.bind(URL);
  const origRevokeUrl = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = function (obj) {
    const u = origCreateUrl(obj);
    stats.urlsCreated++;
    stats.liveUrls.add(u);
    return u;
  };
  URL.revokeObjectURL = function (u) {
    if (stats.liveUrls.delete(u)) stats.urlsRevoked++;
    return origRevokeUrl(u);
  };
  const origAdd = window.addEventListener.bind(window);
  const origRem = window.removeEventListener.bind(window);
  window.addEventListener = function (type, fn, opts) {
    if (type === 'resize') stats.resizeAdded++;
    return origAdd(type, fn, opts);
  };
  window.removeEventListener = function (type, fn, opts) {
    if (type === 'resize') stats.resizeRemoved++;
    return origRem(type, fn, opts);
  };
})();"""


def run(page):
    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')

    # 1. Dictionary & subsetted icon font integrity
    boot_check = page.evaluate("""async () => {
      const dict = await import('/js/dict.js');
      await dict.load();
      await document.fonts.ready;
      const sample = dict.lookup('long_hair');
      const eqTag = dict.lookup('1999');
      const zeroCat = dict.lookup('404');
      return {
        count: dict.count(),
        sample,
        eqTag,
        zeroCat,
      };
    }""")
    check('all 52,475 dictionary entries load losslessly',
          boot_check['count'] == 52475
          and boot_check['sample']['cn'] == '长发'
          and boot_check['eqTag']['cn'] == '1999'
          and boot_check['zeroCat']['cat'] == 0,
          str(boot_check))

    # 2. Heavy batch generation (40 images) memory & queue governance
    heavy = page.evaluate("""async () => {
      const s = await import('/js/store.js');
      await s.saveSettings({ token: 'pst-test', confirmCost: false });
      s.replaceDraft({
        ...s.state.draft,
        model: 'nai-diffusion-4-5-full',
        prompt: '1girl, long_hair, smile, school_uniform',
        negative: 'lowres',
        width: 512,
        height: 768,
        characters: [{ id: 'c1', name: '角色 1', prompt: 'blue_eyes, ribbon', negative: '', pos: 'C3', enabled: true }],
      });
      const jobs = s.enqueue(s.state.draft, 40);
      const sharedDraftBefore = new Set(jobs.map(j => j.draft)).size;
      while (s.queueSummary().active > 0) {
        await new Promise(r => setTimeout(r, 40));
      }
      await new Promise(r => setTimeout(r, 150));
      return {
        sharedDraftBefore,
        imagesCount: s.state.images.length,
        hasPersistedTags: s.state.images.some(img => 'tags' in img),
        queueLen: s.state.queue.length,
        doneRetainingDraft: s.state.queue.filter(j => j.status === 'done' && j.draft !== null).length,
        stripCount: document.querySelectorAll('.recent-strip .strip-item').length,
        bitmapsCreated: window.__memStats.bitmapsCreated,
        bitmapsClosed: window.__memStats.bitmapsClosed,
      };
    }""")
    check('queued batch shares one draft clone across all 40 jobs', heavy['sharedDraftBefore'] == 1, str(heavy['sharedDraftBefore']))
    check('40 generated images stored without redundant tags field',
          heavy['imagesCount'] == 40 and not heavy['hasPersistedTags'], str(heavy))
    check('finished queue is trimmed live and drops completed job drafts',
          heavy['queueLen'] <= 24 and heavy['doneRetainingDraft'] == 0, str(heavy))
    check('all ImageBitmaps created during 40-image generation are closed',
          heavy['bitmapsCreated'] >= 40 and heavy['bitmapsCreated'] == heavy['bitmapsClosed'], str(heavy))
    check('workbench recent strip caps at 24 items', heavy['stripCount'] == 24, str(heavy['stripCount']))

    # 3. Rapid stage switching & openDetail race-condition ObjectURL check
    race = page.evaluate("""async () => {
      const s = await import('/js/store.js');
      const lib = await import('/js/library.js');
      // Fire 12 rapid setStage updates without awaiting
      for (let i = 0; i < 12; i++) {
        s.setStage(s.state.images[i].id);
      }
      await new Promise(r => setTimeout(r, 200));
      // Open detail and trigger rapid library redraws + close
      lib.openDetail(s.state.images[0].id);
      for (let i = 0; i < 6; i++) s.emit('blur');
      await new Promise(r => setTimeout(r, 80));
      window.__onBack();
      await new Promise(r => setTimeout(r, 350));
      // Simulate Android onTrimMemory(40) (backgrounding)
      window.__onTrimMemory(40);
      await new Promise(r => setTimeout(r, 50));
      return {
        liveUrlsAfterBgTrim: window.__memStats.liveUrls.size,
      };
    }""")
    # Only the 1 active stage fullUrl remains live when thumb cache is trimmed to 0!
    check('rapid stage/detail switching leaks 0 ObjectURLs and onTrimMemory(40) clears thumb cache',
          race['liveUrlsAfterBgTrim'] <= 1, str(race))

    # 4. Lazy search tags (Chinese & English) in library + pickFromLibrary listener/lazy check
    search_and_pick = page.evaluate("""async () => {
      const s = await import('/js/store.js');
      const lib = await import('/js/library.js');
      const db = await import('/js/db.js');
      const storage = await import('/js/storage.js');

      // Inject one legacy record with .tags and one orphan img_ blob + unused theme_bg
      const legacy = s.state.images[0];
      legacy.tags = ['1girl', 'long_hair'];
      await db.put('images', legacy);
      await db.put('blobs', { id: 'img_orphan_test', png: new Blob(['orphan']) });
      await db.put('blobs', { id: 'theme_bg', png: new Blob(['bg']) });

      // Test pickFromLibrary lazy loading & masonry resize listener cleanup
      const resizeBefore = window.__memStats.resizeAdded - window.__memStats.resizeRemoved;
      const pickPromise = lib.pickFromLibrary('测试选图');
      await new Promise(r => setTimeout(r, 150));
      const loadedInPick = document.querySelectorAll('.pick-grid .tile img[src]').length;
      const totalInPick = document.querySelectorAll('.pick-grid .tile img').length;
      window.__onBack();
      await pickPromise;
      await new Promise(r => setTimeout(r, 50));
      const resizeAfter = window.__memStats.resizeAdded - window.__memStats.resizeRemoved;

      // Run maintenance: should strip legacy .tags and remove img_orphan_test + theme_bg
      await storage.maintain({ foreground: true });
      const blobKeys = await db.keys('blobs');

      return {
        totalInPick,
        loadedInPick,
        resizeDelta: resizeAfter - resizeBefore,
        legacyStillHasTags: 'tags' in s.state.images[0],
        orphanRemoved: !blobKeys.includes('img_orphan_test') && !blobKeys.includes('theme_bg'),
      };
    }""")
    check('pickFromLibrary lazy-loads visible thumbnails instead of all 40 at once',
          search_and_pick['totalInPick'] == 40 and 0 < search_and_pick['loadedInPick'] < 40,
          str(search_and_pick))
    check('pickFromLibrary disposes window resize listener cleanly',
          search_and_pick['resizeDelta'] == 0, str(search_and_pick))
    check('maintenance strips legacy tags and cleans orphan img_/theme_bg blobs',
          not search_and_pick['legacyStillHasTags'] and search_and_pick['orphanRemoved'],
          str(search_and_pick))

    # Verify Chinese & character-tag search in library UI without persisted .tags
    page.click('.nav-item[data-tab=library]')
    page.fill('.library input.search', '长发 ribbon')
    page.wait_for_timeout(400)
    status_txt = page.locator('.library .lib-status').inner_text()
    check('Chinese + character tag search works via lazy WeakMap index',
          '找到 40 张' in status_txt, status_txt)

    # 5. Cancel + undo of 30 waiting jobs preserves drafts & order even with live queue trimming
    undo_ok = page.evaluate("""async () => {
      const s = await import('/js/store.js');
      s.enqueue(s.state.draft, 30, null, { start: false });
      const undo = s.cancelQueued();
      await new Promise(r => setTimeout(r, 50));
      undo();
      s.pauseQueue();
      const waiting = s.state.queue.filter(j => j.status === 'queued');
      const ok = waiting.length === 30 && waiting.every(j => j.draft && j.draft.prompt.includes('1girl'));
      s.cancelQueued();
      s.resumeQueue();
      return ok;
    }""")
    check('cancelQueued undo restores all 30 jobs and their drafts intact', undo_ok)

    # 6. Native bytesToBase64 chunked correctness across non-3-aligned sizes
    b64_ok = page.evaluate("""async () => {
      const { bytesToBase64, base64ToBytes } = await import('/js/native.js');
      for (const len of [0, 1, 2, 3, 32765, 32766, 32767, 32768, 100003]) {
        const src = new Uint8Array(len);
        for (let i = 0; i < len; i++) src[i] = (i * 131 + 17) & 0xff;
        const b64 = bytesToBase64(src);
        const back = base64ToBytes(b64);
        if (back.length !== len) return false;
        for (let i = 0; i < len; i++) if (back[i] !== src[i]) return false;
      }
      return true;
    }""")
    check('chunked bytesToBase64 round-trips identically across boundary lengths', b64_ok)


def main():
    socketserver.ThreadingTCPServer.allow_reuse_address = True
    handler = functools.partial(Quiet, directory=str(WWW))
    with socketserver.ThreadingTCPServer(('127.0.0.1', PORT), handler) as server:
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        errors = []
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
                ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
                ctx.add_init_script(INSTRUMENT)
                page = ctx.new_page()
                page.on('pageerror', lambda e: errors.append(str(e)))
                page.route('https://image.novelai.net/**', handle)
                page.route('https://api.novelai.net/**', handle)
                run(page)
                check('no page errors', not errors, str(errors))
                browser.close()
        finally:
            server.shutdown()
    failed = [n for n, ok in results if not ok]
    print(f'{len(results) - len(failed)}/{len(results)} passed', ('FAILED: ' + ', '.join(failed)) if failed else '')
    return 1 if failed or errors else 0


if __name__ == '__main__':
    sys.exit(main())
