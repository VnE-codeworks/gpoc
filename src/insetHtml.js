'use strict';

// HTML for the blocks drawn between editor lines: the lines Claude removed, with
// Keep / Undo buttons, and the bar at the top of a changed file. No editor API
// here, so it can be tested with plain Node.

const MAX_REMOVED_ROWS = 40;

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Colours are kept soft on purpose: tinted backgrounds and thin borders, close
// to how Cursor shows a pending change, instead of saturated fills.
const STYLE = `
html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: transparent; }
body {
  font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size);
  font-weight: var(--vscode-editor-font-weight); color: var(--vscode-editor-foreground);
  --row: calc(100vh / var(--rows));
  --del-line: rgba(229, 83, 75, 0.13); --del-word: rgba(229, 83, 75, 0.30); --del-edge: rgba(229, 83, 75, 0.70);
  --green: 52, 168, 110; --keep-text: #7ad3a5;
  --line: rgba(255, 255, 255, 0.13); --line-hover: rgba(255, 255, 255, 0.28);
  --surface: var(--vscode-editorWidget-background, var(--vscode-editor-background));
  --muted: var(--vscode-descriptionForeground, var(--vscode-editor-foreground));
  cursor: default; user-select: none;
}
body.vscode-light, body.vscode-high-contrast-light {
  --del-line: rgba(218, 54, 51, 0.10); --del-word: rgba(218, 54, 51, 0.24); --del-edge: rgba(218, 54, 51, 0.60);
  --green: 26, 127, 75; --keep-text: #1a7f4b;
  --line: rgba(0, 0, 0, 0.15); --line-hover: rgba(0, 0, 0, 0.32);
}
.row { height: var(--row); line-height: var(--row); white-space: pre; overflow: hidden; text-overflow: ellipsis; box-sizing: border-box; }
.del, .more { background: var(--del-line); box-shadow: inset 2px 0 0 var(--del-edge); }
.del .w { background: var(--del-word); border-radius: 2px; }
.more { font-style: italic; opacity: 0.8; padding-left: 1ch; }
.bar {
  height: var(--row); display: flex; align-items: center; gap: 5px;
  font-family: var(--vscode-font-family); font-size: 11px; font-weight: 400; white-space: nowrap;
}
.bar.float { position: absolute; top: 0; right: 14px; }
.bar.file { padding-left: 1px; color: var(--muted); }
button {
  all: unset; box-sizing: border-box; cursor: pointer;
  display: inline-flex; align-items: center; justify-content: center;
  height: min(18px, calc(var(--row) - 2px)); padding: 0 7px;
  font: inherit; line-height: 1; letter-spacing: 0.1px;
  color: var(--muted); background: var(--surface);
  border: 1px solid var(--line); border-radius: 4px;
  transition: border-color 80ms, background-color 80ms, color 80ms;
}
button:hover { color: var(--vscode-editor-foreground); border-color: var(--line-hover); }
button.keep {
  color: var(--keep-text); border-color: rgba(var(--green), 0.45);
  background: linear-gradient(rgba(var(--green), 0.14), rgba(var(--green), 0.14)), var(--surface);
}
button.keep:hover { color: var(--keep-text); border-color: rgba(var(--green), 0.80); background: linear-gradient(rgba(var(--green), 0.24), rgba(var(--green), 0.24)), var(--surface); }
button.nav { padding: 0; width: min(18px, calc(var(--row) - 2px)); }
button svg { width: 10px; height: 10px; display: block; }
.title { color: var(--vscode-editor-foreground); font-weight: 600; }
.sep { opacity: 0.45; }
.plus { color: rgb(var(--green)); }
.minus { color: var(--del-edge); }
.gap { width: 4px; }
`;

const SCRIPT = `
const vscode = acquireVsCodeApi();
const rows = Number(getComputedStyle(document.body).getPropertyValue('--rows')) || 1;
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-act]');
  if (b) vscode.postMessage({ type: 'act', act: b.dataset.act });
});
// A frame swallows wheel events, so the editor is told to scroll instead.
window.addEventListener('wheel', (e) => {
  const lines = e.deltaMode === 1 ? e.deltaY : e.deltaY / (window.innerHeight / rows);
  if (lines) vscode.postMessage({ type: 'wheel', lines });
}, { passive: true });
// The block is as wide as the longest line of the file, which can be wider than
// what is on screen, and then its right end is out of sight (or under the
// minimap). Keep the buttons at the right edge of the part that can be seen.
const bar = document.querySelector('.bar.float');
if (bar && 'IntersectionObserver' in window) {
  const probe = document.createElement('span');
  probe.textContent = '0000000000';
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre';
  document.body.appendChild(probe);
  const ch = probe.getBoundingClientRect().width / 10 || 8;
  probe.remove();
  const longest = Number(document.body.dataset.longest) || 0; // columns the longest line needs
  const reserve = Number(document.body.dataset.reserve) || 0; // minimap and scrollbar, in px
  const place = (r) => {
    if (!(r.width > 0)) return; // not on screen right now
    const width = window.innerWidth;
    let edge;
    if (r.right < width - 1) {
      // The right end of the block is out of sight: stay inside the part that is seen.
      // What is "seen" includes the strip under the minimap, hence the reserve.
      edge = r.right - reserve;
    } else if (r.left > 1) {
      edge = width; // scrolled all the way to the right: the block ends where the text area ends
    } else {
      // All of it counts as seen. It may still end under the minimap, when the longest
      // line is only a little wider than the text area; the longest line tells the two apart.
      const fits = width > longest * ch + 14 + 24;
      edge = fits ? width : width - reserve;
    }
    bar.style.right = Math.max(0, width - edge) + 14 + 'px';
  };
  const steps = [];
  for (let i = 0; i <= 1000; i++) steps.push(i / 1000);
  const io = new IntersectionObserver((entries) => place(entries[entries.length - 1].intersectionRect), { threshold: steps });
  // An observer only reports when the visible share crosses a step, and the first
  // report can come before the editor has settled on the block's width. Starting
  // the observation again makes it report afresh, so do that regularly.
  const measure = () => {
    io.disconnect();
    io.observe(document.body);
  };
  measure();
  setInterval(measure, 500);
  window.addEventListener('resize', measure);
}
window.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'press') {
    const b = document.querySelector('[data-act="' + e.data.act + '"]');
    if (b) b.click();
  } else if (e.data && e.data.type === 'spin') {
    window.dispatchEvent(new WheelEvent('wheel', { deltaY: e.data.deltaY }));
  }
});
`;

function page(rows, tabSize, nonce, body, layout = {}) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>${STYLE}</style></head>
<body style="--rows: ${rows}; tab-size: ${tabSize};" data-longest="${Number(layout.longest) || 0}" data-reserve="${Number(layout.reserve) || 0}">${body}<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
}

/**
 * The block for one change. `removed` is [{ text, from?, to? }]: the old lines,
 * with the part that differs from the new line marked by [from, to).
 * `layout` is { longest, reserve }: the columns the file's longest line needs, and
 * the width in px of what covers the right edge of the editor (minimap, scrollbar).
 * Returns { rows, html }.
 */
function hunkBlock({ removed, tabSize = 4, nonce, keys = {}, layout }) {
  const shown = removed.slice(0, MAX_REMOVED_ROWS);
  const hidden = removed.length - shown.length;
  const rows = Math.max(1, shown.length + (hidden ? 1 : 0));
  let body = '';
  for (const line of shown) {
    let text;
    if (typeof line.from === 'number' && line.to > line.from) {
      text = esc(line.text.slice(0, line.from)) + '<span class="w">' + esc(line.text.slice(line.from, line.to)) + '</span>' + esc(line.text.slice(line.to));
    } else {
      text = esc(line.text);
    }
    body += `<div class="row del">${text || ' '}</div>`;
  }
  if (hidden) body += `<div class="row more">… ${hidden} more removed line${hidden === 1 ? '' : 's'}</div>`;
  body += `<div class="bar float">
<button data-act="undo" title="Restore the lines from before Claude’s change${keys.undo ? ' (' + esc(keys.undo) + ')' : ''}">Undo</button>
<button class="keep" data-act="keep" title="Accept this change${keys.keep ? ' (' + esc(keys.keep) + ')' : ''}">Keep</button>
</div>`;
  return { rows, html: page(rows, tabSize, nonce, body, layout) };
}

/** The bar above the first line of a changed file. Returns { rows, html }. */
function fileBar({ changes, added, removed, viaBash, nonce }) {
  const up = '<svg viewBox="0 0 10 10"><path d="M2 6.5 5 3.5 8 6.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const down = '<svg viewBox="0 0 10 10"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const body = `<div class="bar file">
<span class="title">Claude</span>
<span class="sep">·</span>
<span>${changes} change${changes === 1 ? '' : 's'}${viaBash ? ' via Bash' : ''}</span>
<span class="plus">+${added}</span><span class="minus">−${removed}</span>
<span class="gap"></span>
<button class="nav" data-act="prev" title="Previous change">${up}</button>
<button class="nav" data-act="next" title="Next change">${down}</button>
<button data-act="diff" title="Compare with the file before Claude’s changes">Diff</button>
<button data-act="undoFile" title="Undo every change in this file">Undo File</button>
<button class="keep" data-act="keepFile" title="Accept every change in this file">Keep File</button>
</div>`;
  return { rows: 1, html: page(1, 4, nonce, body) };
}

module.exports = { hunkBlock, fileBar, esc, MAX_REMOVED_ROWS };
