// Injected into every test page. Records DOM insertions that would turn something into stray text:
// an array or an object ("[object HTMLButtonElement]", how the multi-select bar broke) or null /
// undefined / a boolean ("null" next to the queue bar's buttons in 1.6.0).
(() => {
  window.__domProblems = [];
  const bad = (arg) =>
    arg === null ||
    arg === undefined ||
    typeof arg === 'boolean' ||
    Array.isArray(arg) ||
    (typeof arg === 'object' && !(arg instanceof Node)) ||
    (typeof arg === 'string' && /\[object \w+\]/.test(arg));
  for (const proto of [Element.prototype, DocumentFragment.prototype, Document.prototype]) {
    for (const name of ['append', 'prepend', 'replaceChildren', 'before', 'after', 'replaceWith']) {
      const original = proto[name];
      if (typeof original !== 'function') continue;
      proto[name] = function (...args) {
        for (const arg of args)
          if (bad(arg)) window.__domProblems.push(`${name}(${Array.isArray(arg) ? 'Array' : String(arg).slice(0, 60)}) on <${this.nodeName?.toLowerCase()} class="${this.className || ''}">`);
        return original.apply(this, args);
      };
    }
  }
})();
