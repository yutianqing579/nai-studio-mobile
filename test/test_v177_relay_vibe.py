"""v1.7.7 checks: Vibe through a relay. The app used to refuse new Vibe encodings on a relay without asking it;
now it calls the relay's /ai/encode-vibe and only complains when the relay really cannot do it.
Uses a mocked relay at https://relay.test/v1/novelai."""
import json, threading, http.server, socketserver, functools, io, base64, os, sys, time, random
from PIL import Image, PngImagePlugin
from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
WWW = os.environ.get('WWW') or os.path.join(HERE, '..', 'www')
OUT = os.path.join(HERE, 'shots')
os.makedirs(OUT, exist_ok=True)
PORT = 8815
GUARD = open(os.path.join(HERE, 'dom_guard.js'), encoding='utf8').read()
CORS = {'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*'}
RELAY = 'https://relay.test/v1/novelai'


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


def nai_png(params):
    img = Image.new('RGB', (params.get('width', 832), params.get('height', 1216)), (60, 90, 200))
    meta = PngImagePlugin.PngInfo()
    meta.add_text('Software', 'NovelAI')
    meta.add_text('Comment', json.dumps({k: v for k, v in params.items() if k != 'reference_image_multiple'}))
    buf = io.BytesIO()
    img.save(buf, 'PNG', pnginfo=meta)
    return buf.getvalue()


random.seed(7)
RAW = bytes(random.getrandbits(8) for _ in range(1500))
JSON_ENC = base64.b64encode(bytes(random.getrandbits(8) for _ in range(1500))).decode()
mode = {'encode': 'raw'}
# a slow encode is simulated in the page (before the request leaves), so the driver can cancel it meanwhile
SLOW_ENCODE = r"""(() => { const of = window.fetch.bind(window); window.fetch = async (input, init) => {
  if (window.__encDelay && /encode-vibe/.test(String(input && input.url || input))) {
    window.__encWaiting = true; const sig = init && init.signal;
    await new Promise((res, rej) => { const t = setTimeout(res, window.__encDelay);
      sig && sig.addEventListener('abort', () => { clearTimeout(t); window.__encAborted = true; rej(new DOMException('aborted', 'AbortError')); }); });
  }
  return of(input, init); }; })();"""
encodes, gens, official = [], [], []


def handle(route, request):
    if request.method == 'OPTIONS':
        return route.fulfill(status=204, headers=CORS)
    url = request.url
    if not url.startswith('https://relay.test/'):
        official.append(url)
        return route.fulfill(status=500, headers=CORS, body='')
    body = json.loads(request.post_data or '{}')
    if url.endswith('/ai/encode-vibe'):
        encodes.append({'url': url, 'auth': request.headers.get('authorization'), 'body': body})
        m = mode['encode']
        if m == 'raw':
            return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/octet-stream'}, body=RAW)
        if m == 'json':
            return route.fulfill(status=200, headers={**CORS, 'content-type': 'application/json'}, body=json.dumps({'data': JSON_ENC}))
        if m == '404':
            return route.fulfill(status=404, headers={**CORS, 'content-type': 'application/json'}, body=json.dumps({'message': 'Not Found'}))
        if m == 'html':
            return route.fulfill(status=200, headers={**CORS, 'content-type': 'text/html'}, body='<!DOCTYPE html><html><body>relay home</body></html>')
    if url.endswith('/ai/generate-image-stream'):
        gens.append({'url': url, 'body': body})
        png = nai_png(body['parameters'])
        sse = 'event: final\ndata: ' + json.dumps({'event_type': 'final', 'image': base64.b64encode(png).decode()}) + '\n\n'
        return route.fulfill(status=200, headers={**CORS, 'content-type': 'text/event-stream'}, body=sse)
    return route.fulfill(status=404, headers=CORS, body='')


def run(page):
    def wait_until(js, arg=None, timeout=20):
        end = time.time() + timeout
        while time.time() < end:
            if page.evaluate(js, arg):
                return True
            time.sleep(0.1)
        raise TimeoutError('wait_until: ' + js[:80])

    page.goto(f'http://127.0.0.1:{PORT}/index.html')
    page.wait_for_selector('.bottom-nav')
    key = page.evaluate("""async (relay) => { const s = await import('/js/store.js');
      await s.saveSettings({ connection: 'relay', relayUrl: relay, relayKey: 'rk-test', confirmCost: false });
      const c = document.createElement('canvas'); c.width = c.height = 64;
      const g = c.getContext('2d'); g.fillStyle = '#e07030'; g.fillRect(0, 0, 64, 64);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      return (await s.storeReference(blob)).key; }""", RELAY)

    def generate(info):
        """One picture with a single Vibe at the given information value; returns the finished job."""
        page.evaluate("""async ([key, info]) => { const s = await import('/js/store.js');
          s.replaceDraft({ ...s.state.draft, model: 'nai-diffusion-4-5-full', characters: [], precise: [], base: null,
            prompt: 'relay vibe test', vibes: [{ key, strength: 0.6, info }] });
          await s.enqueue(s.state.draft, 1); }""", [key, info])
        wait_until("() => import('/js/store.js').then(s => s.queueSummary().active === 0)")
        return page.evaluate("import('/js/store.js').then(s => { const j = s.state.queue[s.state.queue.length - 1]; return { status: j.status, error: j.error || '' }; })")

    # 1. a relay that answers like NovelAI (raw bytes)
    job = generate(1)
    check('a relay Vibe is encoded through the relay instead of being refused', job['status'] != 'failed' and len(encodes) == 1, str(job))
    e = encodes[0] if encodes else {}
    check('… at the relay\'s own /ai/encode-vibe, with the relay key', e.get('url') == RELAY + '/ai/encode-vibe' and e.get('auth') == 'Bearer rk-test', str(e.get('url')))
    check('… sending the picture, model and information', e.get('body', {}).get('model') == 'nai-diffusion-4-5-full' and e['body'].get('information_extracted') == 1 and len(e['body'].get('image', '')) > 100)
    p = gens[-1]['body']['parameters'] if gens else {}
    check('the picture request carries that encoding', p.get('reference_image_multiple') == [base64.b64encode(RAW).decode()] and p.get('reference_strength_multiple') == [0.6])
    check('nothing went to NovelAI itself', not official, str(official[:2]))
    n = len(encodes)
    job = generate(1)
    check('the same Vibe again reuses the saved encoding', job['status'] != 'failed' and len(encodes) == n, f'{len(encodes) - n} new encodes')

    # 2. a relay that wraps the encoding in JSON
    mode['encode'] = 'json'
    job = generate(0.7)
    p = gens[-1]['body']['parameters']
    check('a relay that answers {"data": base64} also works', job['status'] != 'failed' and p.get('reference_image_multiple') == [JSON_ENC], str(job))

    # 3. a relay without the endpoint
    mode['encode'] = '404'
    g0 = len(gens)
    job = generate(0.5)
    check('a relay without encode-vibe fails that picture with a clear reason', job['status'] == 'failed' and '无法完成 Vibe 编码' in job['error'] and '404' in job['error'] and 'naiv4vibe' in job['error'], str(job))
    check('… and no picture request is sent', len(gens) == g0)

    # 4. a relay that answers with a web page
    mode['encode'] = 'html'
    n = len(encodes)
    job = generate(0.4)
    check('a web page instead of an encoding is not taken as one', job['status'] == 'failed' and '不是 Vibe 编码' in job['error'], str(job))
    mode['encode'] = 'raw'
    job = generate(0.4)
    check('… and is not saved: the next try asks the relay again', job['status'] != 'failed' and len(encodes) == n + 2, f'{len(encodes) - n}')

    # 5. telling an encoding from an error reply (Codex review): nothing that is not an encoding gets through
    b64 = base64.b64encode(bytes(range(256)) * 3).decode()
    cases = page.evaluate("""async (b64) => { const { vibeEncodingOf } = await import('/js/nai.js');
      const te = new TextEncoder(); const bin = (first) => { const a = new Uint8Array(1200); a[0] = first; for (let i = 1; i < a.length; i++) a[i] = (i * 37) & 255; return a; };
      const f = (body, type) => vibeEncodingOf(typeof body === 'string' ? te.encode(body) : body, type);
      return {
        octet: f(bin(7), 'application/octet-stream'),
        octetBrace: f(bin(123), 'application/octet-stream'),
        octetLt: f(bin(60), 'application/octet-stream'),
        untypedBin: f(bin(9), ''),
        untypedBrace: f(bin(123), ''),
        html: f('<!DOCTYPE html><html>error</html>', 'text/html; charset=utf-8'),
        bomHtml: f('\\uFEFF<html><body>502</body></html>', ''),
        commentHtml: f('<!-- upstream --><html>oops</html>', ''),
        textError: f('Internal Server Error', 'text/plain'),
        textB64: f(b64 + '\\n', 'text/plain; charset=utf-8'),
        jsonEmptyFirst: f(JSON.stringify({ encoding: '', data: { encoding: b64 } }), 'application/json'),
        jsonBadThenGood: f(JSON.stringify({ encoding: 'A'.repeat(65), result: b64 }), 'application/json'),
        jsonTruncated: f('{"data": "' + b64.slice(0, 200), 'application/json'),
        jsonObjectOnly: f(JSON.stringify({ data: {} }), 'application/json'),
        untypedJson: f('  ' + JSON.stringify({ vibe: b64 }), ''),
        englishError: f('The upstream service is temporarily unavailable please try your request again later', 'text/plain'),
        wrappedB64: f(b64.match(/.{1,76}/g).join('\\r\\n'), 'text/plain'),
        spacedHtml: f(' '.repeat(300) + '<html><body>502 Bad Gateway</body></html>', ''),
        spacedJson: f('\\uFEFF' + '\\n'.repeat(300) + JSON.stringify({ data: b64 }), ''),
        untypedTruncated: f('{"data": "' + b64.slice(0, 200), ''),
        untypedErrorList: f('[{"error":"upstream unavailable"}]', ''),
        untypedBracketBin: f(bin(91), ''),
        empty: f(new Uint8Array(0), 'application/octet-stream'),
      }; }""", b64)
    check('raw bytes are taken, even when they start with { or <', all(cases[k] for k in ('octet', 'octetBrace', 'octetLt', 'untypedBin', 'untypedBrace')), str({k: bool(cases[k]) for k in ('octet', 'octetBrace', 'octetLt', 'untypedBin', 'untypedBrace')}))
    check('web pages are refused (typed, with a BOM, or starting with a comment)', not cases['html'] and not cases['bomHtml'] and not cases['commentHtml'])
    check('a plain-text error is refused, plain-text base64 is taken', not cases['textError'] and cases['textB64'] == b64)
    check('JSON: the first well-formed field wins, bad or empty ones are skipped', cases['jsonEmptyFirst'] == b64 and cases['jsonBadThenGood'] == b64, str(cases['jsonBadThenGood'])[:40])
    check('JSON: cut-off or empty replies are refused', not cases['jsonTruncated'] and not cases['jsonObjectOnly'] and not cases['empty'])
    check('JSON without a content type is still read', cases['untypedJson'] == b64)
    check('an English error message is not mistaken for base64 (Codex re-check)', not cases['englishError'] and cases['wrappedB64'] == b64)
    check('long leading blanks do not hide a web page or JSON', not cases['spacedHtml'] and cases['spacedJson'] == b64)
    check('cut-off JSON without a content type is refused', not cases['untypedTruncated'])
    check('an untyped JSON error list is refused, raw bytes starting with [ are kept', not cases['untypedErrorList'] and cases['untypedBracketBin'])
    n = len(encodes)
    err = page.evaluate("""async (relay) => { const nai = await import('/js/nai.js'); const c = new AbortController(); c.abort();
      try { await nai.encodeVibe({ connection: 'relay', relayUrl: relay, relayKey: 'rk-test' }, 'AAAA', 'nai-diffusion-4-5-full', 1, { signal: c.signal }); return 'sent'; }
      catch (e) { return e.message; } }""", RELAY)
    page.wait_for_timeout(300)
    check('a cancel that came before sending stops the request from going out', err == '已取消' and len(encodes) == n, f'{err} {len(encodes) - n}')

    # 6. cancelling while a Vibe is being encoded stops that request and saves nothing
    mode['encode'] = 'raw'
    page.evaluate('window.__encDelay = 3000')
    n = len(encodes)
    page.evaluate("""async (key) => { const s = await import('/js/store.js');
      s.replaceDraft({ ...s.state.draft, model: 'nai-diffusion-4-5-full', prompt: 'cancel test', vibes: [{ key, strength: 0.6, info: 0.3 }] });
      await s.enqueue(s.state.draft, 1); }""", key)
    wait_until('() => window.__encWaiting === true', timeout=5)
    page.evaluate("import('/js/store.js').then(s => s.skipCurrent())")
    wait_until("() => import('/js/store.js').then(s => s.queueSummary().active === 0)")
    st = page.evaluate("import('/js/store.js').then(s => s.state.queue[s.state.queue.length - 1].status)")
    check('skipping during encoding cancels the encode request', st == 'cancelled' and len(encodes) == n and page.evaluate('window.__encAborted === true'), f'{st} {len(encodes) - n}')
    page.evaluate('window.__encDelay = 0')
    job = generate(0.3)
    check('… and the next try encodes afresh', job['status'] != 'failed' and len(encodes) == n + 1, str(job))

    # 7. the settings note no longer says Vibe is unavailable
    page.click('.nav-item[data-tab=settings]')
    page.wait_for_timeout(400)
    text = page.locator('.settings').inner_text()
    check('settings say Vibe depends on the relay', 'Vibe 编码要看中转站是否支持' in text and 'Vibe 编码、导演工具一般不可用' not in text)

    problems = page.evaluate('window.__domProblems')
    check('nothing stray turned into text', not problems, '; '.join(problems[:5]))


errors = []
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get('CHROME_PATH'), args=['--no-sandbox'])
    ctx = browser.new_context(viewport={'width': 390, 'height': 844}, device_scale_factor=2, is_mobile=True, has_touch=True, locale='zh-CN')
    ctx.add_init_script(GUARD)
    ctx.add_init_script(SLOW_ENCODE)
    page = ctx.new_page()
    page.on('console', lambda m: errors.append(f'{m.type}: {m.text}') if m.type == 'error' and 'Failed to load resource' not in m.text else None)
    page.on('pageerror', lambda e: errors.append(f'pageerror: {e}'))
    page.route('https://relay.test/**', handle)
    page.route('https://image.novelai.net/**', handle)
    page.route('https://api.novelai.net/**', handle)
    try:
        run(page)
    except Exception as ex:
        print('CRASH', ex.__class__.__name__, str(ex)[:900])
        page.screenshot(path=f'{OUT}/fail.png')
        results.append(('crash', False))
    browser.close()
srv.shutdown()
print('ERRORS', errors)
failed = [n for n, ok in results if not ok]
print(f'{len(results) - len(failed)}/{len(results)} passed', 'FAILED: ' + ', '.join(failed) if failed else '')
sys.exit(1 if failed or errors else 0)
