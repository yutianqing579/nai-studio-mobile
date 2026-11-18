// Injected into every test page. Records DOM insertions that would turn an array or an object
// into text (for example "[object HTMLButtonElement]"), which is how the multi-select bar broke.
(() => {
  window.__domProblems = [];
  const bad = (arg) =>
    Array.isArray(arg) ||
    (arg !== null && typeof arg === 'object' && !(arg instanceof Node)) ||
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
