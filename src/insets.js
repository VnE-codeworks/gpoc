'use strict';

// Draws blocks between editor lines: the lines Claude removed, with Keep / Undo
// buttons, and a bar above the first line of each changed file.
//
// The editor has no stable way for an extension to put anything between two
// lines. This uses "editor insets", an editor feature that is still marked as
// proposed and is off unless the extension is listed under enable-proposed-api
// in the editor's argv.json. Where it is off, `available` is false and the
// extension falls back to CodeLens buttons and hovers.

const vscode = require('vscode');
const crypto = require('crypto');
const core = require('./core');
const html = require('./insetHtml');

const PROPOSAL = 'editorInsets';

function insetApi() {
  try {
    const fn = vscode.window.createWebviewTextEditorInset;
    return typeof fn === 'function' ? fn : null;
  } catch {
    return null;
  }
}

/**
 * Whether the editor lets this extension use insets. When it does not, the editor
 * empties the extension's list of enabled proposals, which is what is checked
 * here; the function itself exists either way and only fails when called.
 */
function insetsEnabled(extension) {
  const declared = extension && extension.packageJSON && extension.packageJSON.enabledApiProposals;
  return Array.isArray(declared) && declared.includes(PROPOSAL) && !!insetApi();
}

class Insets {
  /**
   * @param review   the Review state
   * @param actions  { keep, undo, keepFile, undoFile, next, prev, diff } taking (file, hunkKey?)
   * @param canonOf  maps a document uri to the canonical path the review uses
   * @param extension  this extension (context.extension)
   */
  constructor(review, actions, canonOf, extension) {
    this.review = review;
    this.actions = actions;
    this.canonOf = canonOf;
    this.available = insetsEnabled(extension);
    /** @type {Map<vscode.TextEditor, Map<string, { inset: any, act: (name: string) => void }>>} */
    this.byEditor = new Map();
    this._wheel = 0;
    /** @type {WeakMap<vscode.TextDocument, { version: number, tabSize: number, columns: number }>} */
    this._longest = new WeakMap();

    // Adding blocks sometimes makes the editor jump far away from where it was
    // (seen as a jump to the end of the file). For a moment after blocks are
    // added, a sudden large move that nothing asked for is put back.
    this._guard = null; // { editor, top, until }
    this._subs = [
      vscode.window.onDidChangeTextEditorVisibleRanges((e) => this._onScroll(e)),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (this._guard && e.textEditor === this._guard.editor) this._guard = null; // the user is moving around
      }),
    ];
  }

  /** Call before moving the view on purpose, so the move is not taken for a stray jump. */
  allowMove() {
    this._guard = null;
  }

  _watch(editor) {
    const first = editor.visibleRanges[0];
    if (first) this._guard = { editor, top: first.start.line, until: Date.now() + 1500 };
  }

  _onScroll(e) {
    const g = this._guard;
    if (!g || e.textEditor !== g.editor || !e.visibleRanges[0]) return;
    if (Date.now() > g.until) {
      this._guard = null;
      return;
    }
    const top = e.visibleRanges[0].start.line;
    if (Math.abs(top - g.top) <= 6) {
      g.top = top; // ordinary scrolling
      return;
    }
    if (this.onJump) this.onJump(g.top, top);
    const pos = new vscode.Position(g.top, 0);
    g.editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.AtTop);
  }

  dispose() {
    for (const s of this._subs) s.dispose();
    this._subs = [];
    this._clear();
  }

  _clear() {
    for (const map of this.byEditor.values()) for (const e of map.values()) e.inset.dispose();
    this.byEditor.clear();
  }

  /** True when this editor shows its file inside a diff view, which already shows removed lines. */
  _inDiffView(editor) {
    try {
      const group = vscode.window.tabGroups.all.find((g) => g.viewColumn === editor.viewColumn);
      const input = group && group.activeTab && group.activeTab.input;
      return !!input && input instanceof vscode.TabInputTextDiff;
    } catch {
      return false;
    }
  }

  /** What the blocks need to know to keep their buttons in sight (see insetHtml.js). */
  _layout(doc, tabSize) {
    const cached = this._longest.get(doc);
    let columns;
    if (cached && cached.version === doc.version && cached.tabSize === tabSize) {
      columns = cached.columns;
    } else {
      columns = 0;
      for (let i = 0; i < doc.lineCount; i++) {
        const text = doc.lineAt(i).text;
        let n = 0;
        for (let j = 0; j < text.length; j++) {
          const c = text.charCodeAt(j);
          if (c === 9) n += tabSize - (n % tabSize);
          else n += c >= 0x1100 && (c <= 0x115f || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60)) ? 2 : 1;
        }
        if (n > columns) columns = n;
      }
      this._longest.set(doc, { version: doc.version, tabSize, columns });
    }
    const cfg = vscode.workspace.getConfiguration('editor', doc.uri);
    const beyond = Number(cfg.get('scrollBeyondLastColumn', 4)) || 0;
    let reserve = 0;
    if (cfg.get('minimap.enabled', true) && cfg.get('minimap.side', 'right') === 'right') {
      reserve = Number(cfg.get('minimap.maxColumn', 120)) * Math.max(1, Number(cfg.get('minimap.scale', 1)) || 1);
    }
    return { longest: columns + beyond, reserve };
  }

  /** What should be on screen for one editor: Map of id -> { line, rows, html, onAct }. */
  _wanted(editor) {
    const wanted = new Map();
    const doc = editor.document;
    if (doc.uri.scheme !== 'file' || editor.viewColumn === undefined || this._inDiffView(editor)) return wanted;
    const entry = this.review.entries.get(this.canonOf(doc.uri));
    if (!entry || entry.fileGone || !entry.hunks.length) return wanted;
    const tabSize = Number(editor.options.tabSize) || 4;
    const layout = this._layout(doc, tabSize);
    const lastLine = Math.max(0, doc.lineCount - 1);
    let barHash = '';
    const add = (kind, line, block, onAct) => {
      const hash = crypto.createHash('sha1').update(block.html).digest('hex');
      if (kind === 'file') barHash = hash;
      // Blocks at the same line are stacked in the order they were made. A change on the
      // first line shares its line with the file bar, so it is remade whenever the bar is,
      // which keeps the bar on top.
      const id = `${kind}|${line}|${block.rows}|${hash}${kind !== 'file' && line === -1 ? barHash : ''}`;
      wanted.set(id, { line, rows: block.rows, html: block.html, onAct });
    };

    // The nonce is fixed per content so that unchanged blocks keep their id and are not redrawn.
    const nonce = 'gpoc';
    add('file', -1, html.fileBar({ changes: entry.hunks.length, added: entry.added, removed: entry.removed, viaBash: entry.viaBash, nonce }), (act) => {
      const fn = this.actions[act];
      if (fn) fn(entry.file);
    });

    for (const h of entry.hunks) {
      const key = core.hunkKey(h);
      const marks = new Map(core.innerChanges(entry.baseLines, entry.curLines, h).map((c) => [c.baseLine, c]));
      const removed = [];
      for (let i = h.baseStart; i < h.baseStart + h.baseCount; i++) {
        const text = entry.baseLines[i];
        const m = marks.get(i);
        removed.push(m ? { text, from: m.prefix, to: text.length - m.suffix } : { text });
      }
      // The block sits above the first new line of the change (after the line before it).
      const line = Math.min(h.curStart - 1, lastLine);
      add('hunk:' + key, line, html.hunkBlock({ removed, tabSize, nonce, layout }), (act) => {
        const fn = this.actions[act];
        if (fn) fn(entry.file, key);
      });
    }
    return wanted;
  }

  update() {
    if (!this.available) return;
    const create = insetApi();
    const visible = new Set(vscode.window.visibleTextEditors);
    for (const [editor, map] of this.byEditor) {
      if (visible.has(editor)) continue;
      for (const e of map.values()) e.inset.dispose();
      this.byEditor.delete(editor);
    }
    for (const editor of visible) {
      const wanted = this._wanted(editor);
      let have = this.byEditor.get(editor);
      if (!have) {
        if (!wanted.size) continue;
        have = new Map();
        this.byEditor.set(editor, have);
      }
      for (const [id, e] of have) {
        if (wanted.has(id)) continue;
        have.delete(id); // before dispose, so its dispose event is not taken for the editor closing
        e.inset.dispose();
      }
      let watching = false;
      for (const [id, w] of wanted) {
        const existing = have.get(id);
        if (existing) {
          existing.onAct = w.onAct;
          continue;
        }
        if (!watching) {
          watching = true;
          this._watch(editor);
        }
        let inset;
        try {
          inset = create.call(vscode.window, editor, w.line, w.rows, { enableScripts: true });
        } catch (e) {
          if (this.onError) this.onError(e);
          this.available = false; // switched off after all: fall back for the rest of the session
          this._clear();
          return;
        }
        const record = { inset, onAct: w.onAct };
        have.set(id, record);
        inset.webview.onDidReceiveMessage((msg) => this._message(editor, record, msg));
        inset.onDidDispose(() => {
          if (have.get(id) === record) have.delete(id);
        });
        inset.webview.html = w.html;
      }
    }
  }

  _message(editor, record, msg) {
    if (!msg) return;
    if (msg.type === 'act') {
      record.onAct(msg.act);
      // A click moves the keyboard focus into the block; hand it back to the editor.
      vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false }).then(undefined, () => {});
    } else if (msg.type === 'wheel' && editor === vscode.window.activeTextEditor && typeof msg.lines === 'number') {
      this.allowMove();
      this._wheel += msg.lines;
      const whole = this._wheel > 0 ? Math.floor(this._wheel) : Math.ceil(this._wheel);
      if (whole !== 0) {
        this._wheel -= whole;
        vscode.commands.executeCommand('editorScroll', { to: whole > 0 ? 'down' : 'up', by: 'line', value: Math.abs(whole), revealCursor: false });
      }
    }
  }

  /** Test helper: presses a button inside a block the way a click would. */
  press(file, hunkKey, act) {
    for (const [editor, map] of this.byEditor) {
      if (this.canonOf(editor.document.uri) !== file) continue;
      for (const [id, e] of map) {
        if (hunkKey ? id.startsWith('hunk:' + hunkKey + '|') : id.startsWith('file|')) {
          e.inset.webview.postMessage(act.startsWith('spin:') ? { type: 'spin', deltaY: Number(act.slice(5)) } : { type: 'press', act });
          return true;
        }
      }
    }
    return false;
  }
}

module.exports = { Insets };
