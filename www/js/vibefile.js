// NovelAI Vibe files (.naiv4vibe / .naiv4vibebundle) and Vibe-library entries. No UI, no storage.
// Format checks follow NovelAI Prompt Studio's electron/vibeImport.js and vibes.js (GPL-3.0).

export const MODEL_KEY = {
  'nai-diffusion-5-full': 'v5full',
  'nai-diffusion-5-curated': 'v5curated',
  'nai-diffusion-4-full': 'v4full',
  'nai-diffusion-4-curated-preview': 'v4curated',
  'nai-diffusion-4-5-full': 'v4-5full',
  'nai-diffusion-4-5-curated': 'v4-5curated',
};
export const KEY_MODEL = Object.fromEntries(Object.entries(MODEL_KEY).map(([m, k]) => [k, m]));

const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
export const isBase64 = (v) => typeof v === 'string' && v.length > 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(v);

/** A .naiv4vibe document NovelAI (or another tool) could have written. */
export function validVibeDoc(doc) {
  if (doc?.identifier !== 'novelai-vibe-transfer' || doc.version !== 1 || !isObject(doc.encodings) || !['image', 'encoding'].includes(doc.type)) return false;
  for (const variants of Object.values(doc.encodings)) {
    if (!isObject(variants)) return false;
    for (const v of Object.values(variants)) if (!isBase64(v?.encoding) || (v.params != null && !Number.isFinite(v.params.information_extracted))) return false;
  }
  const content = doc.type === 'image' ? doc.image : Object.values(doc.encodings).flatMap(Object.values)[0]?.encoding;
  return isBase64(content);
}

/** The documents inside a file's text: one .naiv4vibe, or the list in a bundle. */
export function vibeDocsFromJson(text) {
  const parsed = JSON.parse(text);
  if (parsed?.identifier === 'novelai-vibe-transfer-bundle' && Array.isArray(parsed.vibes)) return parsed.vibes;
  return [parsed];
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The information-extracted value a stored encoding was made with (null when unknown). */
export function variantInfo(entry, v) {
  return v?.params?.information_extracted ?? (entry.type === 'encoding' ? entry.importInfo?.information_extracted : null) ?? null;
}

/** Models a library entry already has encodings for. */
export function entryModels(entry) {
  return Object.keys(entry.encodings || {})
    .filter((k) => Object.keys(entry.encodings[k] || {}).length)
    .map((k) => KEY_MODEL[k])
    .filter(Boolean);
}

/**
 * The stored encoding to use for model and info, or null. An entry without a picture only has what was
 * encoded for it, so its information-extracted value is fixed and any of its encodings for the model will do.
 */
export function storedEncoding(entry, model, info = 1) {
  const variants = Object.values(entry.encodings?.[MODEL_KEY[model]] || {});
  if (!variants.length) return null;
  const exact = variants.find((v) => {
    const i = variantInfo(entry, v);
    return i === null ? info === 1 : Math.abs(i - info) < 0.001;
  });
  if (exact) return exact.encoding;
  return entry.imageKey ? null : variants[0].encoding;
}

/** For an entry without a picture: the information-extracted value it was encoded with. */
export function fixedInfo(entry, model) {
  if (entry.imageKey) return null;
  const variants = Object.values(entry.encodings?.[MODEL_KEY[model]] || {});
  const all = variants.length ? variants : Object.values(entry.encodings || {}).flatMap(Object.values);
  const i = all.length ? variantInfo(entry, all[0]) : null;
  return i ?? entry.importInfo?.information_extracted ?? 1;
}
