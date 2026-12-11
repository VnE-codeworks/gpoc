'use strict';

// Turns on an editor feature that is off by default ("proposed API") for this
// extension, by adding it to the editor's argv.json. That file is JSON with
// comments, so it is edited as text and everything else in it stays as it was.

const KEY = 'enable-proposed-api';
const LEGACY_ID = 'vnecode.vnecode-review'; // this extension's id before it was renamed

const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

function stripComments(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === '\\') out += text[++i] || '';
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
    } else {
      out += c;
    }
  }
  return out;
}

function parse(text) {
  const value = JSON.parse(stripComments(text).replace(/,(\s*[}\]])/g, '$1'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
  return value;
}

function isEnabled(text, id) {
  try {
    const list = parse(text)[KEY];
    return Array.isArray(list) && list.some((x) => same(x, id));
  } catch {
    return false;
  }
}

/**
 * Returns the new file text with `id` enabled, the same text if it already was,
 * or null if the file cannot be changed safely (then nothing should be written).
 */
function enable(text, id) {
  if (!text.trim()) text = '{\n}\n';
  let current;
  try {
    current = parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(current[KEY]) && current[KEY].some((x) => same(x, id))) return text;
  if (KEY in current) {
    // There is a list already: put this extension in it, in place of its old id if that is there.
    if (!Array.isArray(current[KEY]) || !current[KEY].every((x) => typeof x === 'string')) return null;
    const list = current[KEY].filter((x) => !same(x, LEGACY_ID)).concat(id);
    const m = /^([^\n]*)("enable-proposed-api"\s*:\s*)\[[^\]]*\]/m.exec(text);
    if (!m || m[1].includes('//')) return null; // inside a comment, or laid out in a way not handled here
    const start = m.index + m[1].length + m[2].length;
    const end = m.index + m[0].length;
    const next = text.slice(0, start) + '[' + list.map((x) => JSON.stringify(x)).join(', ') + ']' + text.slice(end);
    return verified(next, current, id, list);
  }

  // The object's opening brace: the first one that is not inside a comment.
  const bare = stripComments(text);
  let brace = -1;
  for (let i = 0, j = 0; i < text.length && j < bare.length; i++) {
    // stripComments keeps every character outside comments in order, so walk both.
    if (text[i] === bare[j]) {
      if (text[i] === '{' && text.slice(0, i).split('\n').pop().indexOf('//') < 0) {
        brace = i;
        break;
      }
      j++;
    }
  }
  if (brace < 0) return null;
  const hasOtherKeys = Object.keys(current).length > 0;
  const insert = `\n\t// Added by the GPOC extension: lets it draw removed lines and buttons inside the editor.\n\t"${KEY}": ["${id}"]${hasOtherKeys ? ',' : ''}`;
  const next = text.slice(0, brace + 1) + insert + text.slice(brace + 1);
  return verified(next, current, id, [id]);
}

/** The edited text, if it parses and differs from before only in the list; otherwise null. */
function verified(next, before, id, list) {
  try {
    const check = parse(next);
    if (JSON.stringify(check[KEY]) !== JSON.stringify(list)) return null;
    for (const k of Object.keys(before)) if (k !== KEY && JSON.stringify(check[k]) !== JSON.stringify(before[k])) return null;
    if (Object.keys(check).length !== new Set(Object.keys(before).concat(KEY)).size) return null;
  } catch {
    return null;
  }
  return next;
}

module.exports = { enable, isEnabled };
