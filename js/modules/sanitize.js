/**
 * Shared HTML, Attribute & Inline-Handler Escaping Utilities
 * Prevents XSS when rendering user-entered, imported CSV/OCR, or shared Firestore data.
 */

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Escapes a string value intended for a single-quoted JS string literal inside
 * an HTML attribute (e.g. onclick="fn('...')").
 */
export function escapeJsAttr(value) {
  const jsSafe = String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e');
  return escapeHtml(jsSafe);
}

/**
 * Validates hex CSS colors before interpolating into inline style attributes.
 */
export function sanitizeColor(color, fallback = '#38bdf8') {
  const str = String(color ?? '').trim();
  return /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(str) ? str : fallback;
}
