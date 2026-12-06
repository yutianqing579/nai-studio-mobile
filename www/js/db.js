// Local storage: everything lives in this app's IndexedDB on the phone.
const NAME = 'nai-studio-mobile';
const VERSION = 1;
let dbPromise;

function open() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('images')) {
        const s = db.createObjectStore('images', { keyPath: 'id' });
        s.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
      if (!db.objectStoreNames.contains('materials')) db.createObjectStore('materials', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('dict')) db.createObjectStore('dict', { keyPath: 'tag' });
      if (!db.objectStoreNames.contains('collections')) db.createObjectStore('collections', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('vibes')) db.createObjectStore('vibes', { keyPath: 'id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function wrap(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store(name, mode = 'readonly') {
  const db = await open();
  return db.transaction(name, mode).objectStore(name);
}

export async function get(name, key) {
  return wrap((await store(name)).get(key));
}
export async function put(name, value) {
  return wrap((await store(name, 'readwrite')).put(value));
}
export async function del(name, key) {
  return wrap((await store(name, 'readwrite')).delete(key));
}
export async function all(name) {
  return wrap((await store(name)).getAll());
}

/** Visits rows in one readonly transaction. fn must be synchronous; rows are not retained. */
export async function forEach(name, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, 'readonly');
    const req = tx.objectStore(name).openCursor();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || req.error);
    tx.onabort = () => reject(tx.error || new Error('读取存储失败'));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      try {
        fn(cursor.value, cursor.key);
        cursor.continue();
      } catch (e) {
        tx.abort();
        reject(e);
      }
    };
  });
}
export async function clear(name) {
  return wrap((await store(name, 'readwrite')).clear());
}
export async function putMany(name, values) {
  const db = await open();
  const tx = db.transaction(name, 'readwrite');
  const s = tx.objectStore(name);
  for (const v of values) s.put(v);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function kvGet(key, fallback = null) {
  const row = await get('kv', key);
  return row ? row.v : fallback;
}
export async function kvSet(key, value) {
  return put('kv', { k: key, v: value });
}

/** Saves the image record and its blobs in one transaction. */
export async function saveImage(record, png, thumb) {
  const db = await open();
  const tx = db.transaction(['images', 'blobs'], 'readwrite');
  tx.objectStore('images').put(record);
  tx.objectStore('blobs').put({ id: record.id, png, thumb });
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(record);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('存储空间不足或写入失败'));
  });
}

export async function deleteImages(ids) {
  const db = await open();
  const tx = db.transaction(['images', 'blobs'], 'readwrite');
  for (const id of ids) {
    tx.objectStore('images').delete(id);
    tx.objectStore('blobs').delete(id);
  }
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export function uid(prefix = '') {
  const r = crypto.getRandomValues(new Uint32Array(2));
  return prefix + Date.now().toString(36) + r[0].toString(36) + r[1].toString(36).slice(0, 4);
}

export async function keys(name) {
  return wrap((await store(name)).getAllKeys());
}

/** Updates an existing image atomically; null row keeps its blobs. Never revives a deleted image. */
export async function replaceImageData(record, row) {
  const db = await open();
  const tx = db.transaction(['images', 'blobs'], 'readwrite');
  const images = tx.objectStore('images');
  let saved = null;
  images.get(record.id).onsuccess = (event) => {
    if (!event.target.result) return;
    images.put(record);
    if (row) tx.objectStore('blobs').put(row);
    saved = record;
  };
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(saved);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('存储空间不足或写入失败'));
  });
}

/** Drops derived search tags without overwriting edits or recreating concurrently deleted rows. */
export async function stripImageTags() {
  const db = await open();
  const tx = db.transaction('images', 'readwrite');
  const req = tx.objectStore('images').openCursor();
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    const row = cursor.value;
    if ('tags' in row) {
      delete row.tags;
      cursor.update(row);
    }
    cursor.continue();
  };
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('更新存储失败'));
  });
}

export async function deleteMany(name, ids) {
  if (!ids.length) return;
  const db = await open();
  const tx = db.transaction(name, 'readwrite');
  const s = tx.objectStore(name);
  for (const id of ids) s.delete(id);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}
