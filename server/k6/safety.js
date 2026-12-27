// Which requests a safety-limited site accepts. Used by the compiler and by runner.js inside k6, so both agree.

const SAFE = ['GET', 'HEAD'];
// frameworks let these turn a harmless method into another one
const OVERRIDE = /^x-(http-method|(http-)?method-override)$/i;
// spellings of a path that a server may read as a different path
const AMBIGUOUS = /[\\\s]|\/\/|\/\.{1,2}(?:[/?]|$)|%(?:2e|2f|5c|0|1)/i;

export function isWrite(method) {
  return SAFE.indexOf(method.toUpperCase()) === -1;
}

export function overridesMethod(headers) {
  return Object.keys(headers || {}).some((h) => OVERRIDE.test(h.trim()));
}

/**
 * allowedWrites: [{ method, path }]. The whole path has to match, with the query string; "*" stands for one path segment.
 */
export function writeAllowed(method, url, allowedWrites) {
  const m = /^https?:\/\/[^/?#\\]+([^#]*)/i.exec(url);
  if (!m) return false;
  const path = m[1][0] === '/' ? m[1] : `/${m[1]}`;
  if (AMBIGUOUS.test(path)) return false;
  return (allowedWrites || []).some((w) => {
    if (w.method !== method.toUpperCase()) return false;
    const pattern = w.path.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/?&=]+');
    return new RegExp(`^${pattern}$`).test(path);
  });
}
