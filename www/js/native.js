// Bridge to the Android shell. In a desktop browser the same calls fall back to web APIs,
// which is how the page is tested outside the phone.
const NB = window.NativeBridge || null;
export const isNative = !!NB;

const pending = new Map();
let seq = 0;

window.__nativeHttp = async (id, status, info, error) => {
  const job = pending.get(id);
  pending.delete(id);
  if (!job) {
    NB?.release(id);
    return;
  }
  if (error) {
    NB.release(id);
    job.reject(Object.assign(new Error(error), { network: true }));
    return;
  }
  try {
    const response = await fetch('/__resp/' + id, { cache: 'no-store' });
    const body = new Uint8Array(await response.arrayBuffer());
    job.resolve({ status, contentType: info?.contentType || '', body });
  } catch (e) {
    job.reject(Object.assign(new Error('读取响应失败：' + e.message), { network: true }));
  } finally {
    NB.release(id);
  }
};

/** HTTP without CORS limits on the phone. Resolves to {status, contentType, body: Uint8Array}. */
export function request({ method = 'GET', url, headers = {}, body = null, timeout = 180000, signal } = {}) {
  const cancelled = () => Object.assign(new Error('已取消'), { aborted: true });
  if (NB) {
    return new Promise((resolve, reject) => {
      const id = 'r' + Date.now().toString(36) + '_' + seq++;
      // a cancel that lands while the downloaded body is being read still wins
      pending.set(id, { resolve: (v) => (signal?.aborted ? reject(cancelled()) : resolve(v)), reject });
      if (signal) {
        if (signal.aborted) {
          pending.delete(id);
          return reject(cancelled());
        }
        signal.addEventListener('abort', () => {
          NB.abort(id);
          const job = pending.get(id);
          if (job) {
            pending.delete(id);
            job.reject(cancelled());
          }
        });
      }
      NB.http(id, method, url, JSON.stringify(headers), body == null ? '' : String(body), timeout);
    });
  }
  if (signal?.aborted) return Promise.reject(cancelled()); // cancelled before it was sent
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  signal?.addEventListener('abort', () => controller.abort());
  return fetch(url, { method, headers, body, signal: controller.signal })
    .then(async (r) => {
      const res = { status: r.status, contentType: r.headers.get('content-type') || '', body: new Uint8Array(await r.arrayBuffer()) };
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      return res;
    })
    .catch((e) => {
      throw Object.assign(new Error(e.name === 'AbortError' ? '已取消或超时' : e.message), {
        network: true,
        aborted: signal?.aborted,
      });
    })
    .finally(() => clearTimeout(timer));
}

export function bytesToBase64(bytes) {
  if (!bytes?.length) return '';
  const chunk = 32766; // multiple of 3 so each slice encodes cleanly without inner '=' padding
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunk) {
    parts.push(btoa(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk))));
  }
  return parts.join('');
}

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function download(name, bytes, mime) {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** Saves an image to the phone gallery (Pictures/NAI Studio). */
export async function saveImage(name, bytes, mime = 'image/png') {
  if (!NB) {
    download(name, bytes, mime);
    return 'ok';
  }
  if (bytes.length > 1048576 && typeof NB.imageOpen === 'function') {
    const handle = 'i' + Date.now().toString(36) + '_' + seq++;
    const opened = NB.imageOpen(handle, name, mime);
    if (opened !== 'ok') return opened;
    try {
      const step = 786432; // 768 KB (divisible by 3)
      for (let i = 0; i < bytes.length; i += step) {
        const r = NB.fileWrite(handle, bytesToBase64(bytes.subarray(i, i + step)));
        if (r !== 'ok') throw new Error(r);
      }
      return NB.fileClose(handle, true);
    } catch (e) {
      NB.fileClose(handle, false);
      return String(e.message || e);
    }
  }
  return NB.saveImage(name, bytesToBase64(bytes), mime);
}

export async function share(name, bytes, mime = 'image/png') {
  if (NB) return NB.share(name, bytesToBase64(bytes), mime);
  const file = new File([bytes], name, { type: mime });
  if (navigator.canShare?.({ files: [file] })) {
    await navigator.share({ files: [file] });
    return 'ok';
  }
  download(name, bytes, mime);
  return 'ok';
}

export async function copyText(text) {
  if (NB) {
    NB.copyText(text);
    return;
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
}

export async function readClipboard() {
  if (NB) return NB.readClipboard();
  try {
    return await navigator.clipboard.readText();
  } catch {
    return '';
  }
}

export function openUrl(url) {
  if (NB) NB.openUrl(url);
  else window.open(url, '_blank');
}

export function keepScreenOn(on) {
  NB?.keepScreenOn(!!on);
}

/** A short haptic tick. Native builds use the system haptic (no permission needed, follows the phone's setting). */
export function haptic() {
  if (NB && typeof NB.haptic === 'function') NB.haptic();
  else
    try {
      navigator.vibrate?.(15);
    } catch {}
}

/** A much lighter tick, for each step of a gesture (a swipe picking up one more tag). Silent on the web. */
export function hapticTick() {
  if (NB && typeof NB.tick === 'function') NB.tick();
}

export function setBarColor(color) {
  NB?.setBarColor(color);
}

export function appVersion() {
  return NB ? NB.version() : 'web';
}

/** Opens the system picker. Resolves with File[] (empty when cancelled). */
export function pickFiles({ accept = 'image/*', multiple = false } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.style.display = 'none';
    let done = false;
    const finish = (files) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => finish([...(input.files || [])]));
    input.addEventListener('cancel', () => finish([]));
    document.body.append(input);
    input.click();
  });
}

/** Writes a large file in chunks (Download/NAI Studio on the phone). */
export async function saveLargeFile(name, mime, chunks) {
  if (!NB) {
    const parts = [];
    for await (const c of chunks) parts.push(c);
    const url = URL.createObjectURL(new Blob(parts, { type: mime }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return 'ok';
  }
  const handle = 'f' + Date.now().toString(36);
  const opened = NB.fileOpen(handle, name, mime);
  if (opened !== 'ok') return opened;
  try {
    for await (const c of chunks) {
      for (let i = 0; i < c.length; i += 1 << 20) {
        const r = NB.fileWrite(handle, bytesToBase64(c.subarray(i, i + (1 << 20))));
        if (r !== 'ok') throw new Error(r);
      }
    }
    return NB.fileClose(handle, true);
  } catch (e) {
    NB.fileClose(handle, false);
    throw e;
  }
}
