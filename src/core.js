'use strict';

// Pure review logic: line diff into hunks, and the line operations behind
// Keep and Undo. No editor API here so it can be tested with plain Node.

const MAX_DIFF_LINES = 8000; // changed region (base + current) above this becomes one hunk
const MAX_DIFF_DEPTH = 1500; // edit distance above this becomes one hunk

function splitLines(text) {
  return text.split(/\r?\n/);
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/**
 * Line diff of base -> cur.
 * Returns hunks { baseStart, baseCount, curStart, curCount } (0-based lines):
 * base lines [baseStart, baseStart+baseCount) were replaced by
 * cur lines [curStart, curStart+curCount).
 */
function diffLines(base, cur) {
  let start = 0;
  while (start < base.length && start < cur.length && base[start] === cur[start]) start++;
  let endA = base.length;
  let endB = cur.length;
  while (endA > start && endB > start && base[endA - 1] === cur[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 && m === 0) return [];
  const whole = [{ baseStart: start, baseCount: n, curStart: start, curCount: m }];
  if (n === 0 || m === 0 || n + m > MAX_DIFF_LINES) return whole;

  // Myers O(ND). v[k] = furthest x on diagonal k; one snapshot per round for backtracking.
  const max = n + m;
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace = [];
  let depth = -1;
  for (let d = 0; d <= max && depth < 0; d++) {
    if (d > MAX_DIFF_DEPTH) return whole;
    trace.push(v.slice(offset - d, offset + d + 1)); // state after round d-1, index k+d
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) x = v[offset + k + 1];
      else x = v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && base[start + x] === cur[start + y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        depth = d;
        break;
      }
    }
  }

  const ops = [];
  let x = n;
  let y = m;
  for (let d = depth; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && prev[k - 1 + d] < prev[k + 1 + d])) prevK = k + 1;
    else prevK = k - 1;
    const prevX = prev[prevK + d];
    const prevY = prevX - prevK;
    ops.push(prevK === k + 1 ? { ins: true, x: prevX, y: prevY } : { ins: false, x: prevX, y: prevY });
    x = prevX;
    y = prevY;
  }
  ops.reverse();

  const hunks = [];
  let h = null;
  let nextX = -1;
  let nextY = -1;
  for (const op of ops) {
    if (!h || op.x !== nextX || op.y !== nextY) {
      h = { baseStart: start + op.x, baseCount: 0, curStart: start + op.y, curCount: 0 };
      hunks.push(h);
    }
    if (op.ins) {
      h.curCount++;
      nextX = op.x;
      nextY = op.y + 1;
    } else {
      h.baseCount++;
      nextX = op.x + 1;
      nextY = op.y;
    }
  }
  return hunks;
}

function hunkKey(h) {
  return `${h.baseStart}:${h.baseCount}:${h.curStart}:${h.curCount}`;
}

function stats(hunks) {
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    added += h.curCount;
    removed += h.baseCount;
  }
  return { added, removed };
}

/** Keep: the baseline takes over the current lines of this hunk. Returns new base lines. */
function keepHunk(base, cur, h) {
  return base
    .slice(0, h.baseStart)
    .concat(cur.slice(h.curStart, h.curStart + h.curCount), base.slice(h.baseStart + h.baseCount));
}

/** Undo: the current text gets the baseline lines of this hunk back. Returns new current lines. */
function undoHunk(base, cur, h) {
  return cur
    .slice(0, h.curStart)
    .concat(base.slice(h.baseStart, h.baseStart + h.baseCount), cur.slice(h.curStart + h.curCount));
}

/**
 * The same Undo as a single text replacement, so the editor can apply it without
 * replacing the whole document. Positions are [line, character].
 * Text to insert = (leadingBreak ? eol : '') + lines.join(eol) + (trailingBreak ? eol : '').
 */
function undoEdit(base, cur, h) {
  const s = h.curStart;
  const c = h.curCount;
  const lines = base.slice(h.baseStart, h.baseStart + h.baseCount);
  const last = cur.length - 1;
  if (s + c < cur.length) {
    return { start: [s, 0], end: [s + c, 0], lines, leadingBreak: false, trailingBreak: lines.length > 0 };
  }
  // The hunk runs to the end of the document: there is no following line to anchor on.
  if (s === 0) {
    return { start: [0, 0], end: [last, cur[last].length], lines, leadingBreak: false, trailingBreak: false };
  }
  return {
    start: [s - 1, cur[s - 1].length],
    end: [last, cur[last].length],
    lines,
    leadingBreak: lines.length > 0,
    trailingBreak: false,
  };
}

/** Applies an undoEdit result to lines (used by tests to check it against undoHunk). */
function applyEdit(cur, edit) {
  const text = cur.join('\n');
  const toOffset = ([line, ch]) => {
    let off = 0;
    for (let i = 0; i < line; i++) off += cur[i].length + 1;
    return off + ch;
  };
  const insert = (edit.leadingBreak ? '\n' : '') + edit.lines.join('\n') + (edit.trailingBreak ? '\n' : '');
  return (text.slice(0, toOffset(edit.start)) + insert + text.slice(toOffset(edit.end))).split('\n');
}

/**
 * For a line that was edited rather than replaced: how much it shares with the
 * old line at the start and at the end. Returns null when so little is shared
 * that marking the difference would not help.
 */
function innerChange(before, after) {
  const max = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < max && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < max - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  const indent = after.length - after.trimStart().length;
  const shared = Math.max(0, prefix - indent) + suffix;
  if (shared < 2 || shared < (max - indent) / 4) return null;
  return { prefix, suffix };
}

/**
 * Pairs the old and new lines of a hunk where that is unambiguous (same number
 * of lines on both sides). Returns [{ baseLine, curLine, prefix, suffix }].
 */
function innerChanges(base, cur, h) {
  if (h.baseCount !== h.curCount || h.baseCount === 0 || h.baseCount > 200) return [];
  const out = [];
  for (let i = 0; i < h.baseCount; i++) {
    const c = innerChange(base[h.baseStart + i], cur[h.curStart + i]);
    if (c) out.push({ baseLine: h.baseStart + i, curLine: h.curStart + i, ...c });
  }
  return out;
}

module.exports = { innerChange, innerChanges, splitLines, detectEol, diffLines, hunkKey, stats, keepHunk, undoHunk, undoEdit, applyEdit };
