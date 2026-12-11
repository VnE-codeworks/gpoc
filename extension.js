'use strict';

// GPOC: shows what Claude Code changed and lets you keep or undo it,
// per hunk, per file, or all at once. The official Claude Code extension is not
// touched; a Claude Code hook (hook/snapshot.js) saves each file before it is
// edited, and this extension compares that baseline with the current file.
// Changes made by Bash commands arrive the same way (hook/shadow.js).

const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const core = require('./src/core');
const hooksCfg = require('./src/hooks');
const argvFile = require('./src/argv');
const { Insets } = require('./src/insets');

const EXTENSION_ID = 'VnELabs.gpoc';

const HOME = process.env.GPOC_HOME || path.join(os.homedir(), '.gpoc');
const BASE_DIR = path.join(HOME, 'baselines');
const HOOK_DIR = path.join(HOME, 'hook');
const HOOK_DEST = path.join(HOOK_DIR, 'snapshot.js');
const SCHEME = 'gpoc-base';
const STALE_UNAPPLIED_MS = 30 * 60 * 1000;

let log;

function canon(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    try {
      return path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p));
    } catch {
      return path.resolve(p);
    }
  }
}

function removeStore(storePath) {
  for (const p of [storePath, storePath.slice(0, -'.json'.length) + '.applied']) {
    try {
      fs.unlinkSync(p);
    } catch {
      // already gone
    }
  }
}

// ---------------------------------------------------------------- review state

class Review {
  constructor() {
    /** @type {Map<string, any>} canonical file path -> entry */
    this.entries = new Map();
    this._emitter = new vscode.EventEmitter();
    this.onDidChange = this._emitter.event;
    this._timer = null;
    this._running = Promise.resolve();
  }

  schedule(delay = 150) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.refresh(), delay);
  }

  /** Refreshes are serialised so two of them never interleave. */
  refresh() {
    this._running = this._running.then(() => this._refresh()).catch((e) => log.appendLine('refresh failed: ' + e));
    return this._running;
  }

  _inWorkspace(file) {
    return (vscode.workspace.workspaceFolders || []).some((f) => {
      const root = canon(f.uri.fsPath);
      return file === root || file.startsWith(root + path.sep);
    });
  }

  async _refresh() {
    const next = new Map();
    let names = [];
    try {
      names = await fs.promises.readdir(BASE_DIR);
    } catch {
      // no baselines yet
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const storePath = path.join(BASE_DIR, name);
      let rec;
      try {
        rec = JSON.parse(await fs.promises.readFile(storePath, 'utf8'));
      } catch {
        continue; // being written
      }
      if (!rec || typeof rec.file !== 'string' || typeof rec.content !== 'string') continue;

      // Not applied: the edit is still waiting for permission, or it was denied.
      if (!fs.existsSync(storePath.slice(0, -'.json'.length) + '.applied')) {
        if (Date.now() - (rec.createdAt || 0) > STALE_UNAPPLIED_MS) removeStore(storePath);
        continue;
      }
      if (!this._inWorkspace(rec.file)) continue;

      // Disk is the truth for Claude's edits; an open editor may not have reloaded yet.
      // Only unsaved edits in the editor take precedence.
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && d.isDirty && canon(d.uri.fsPath) === rec.file);
      let curText = null;
      if (doc) curText = doc.getText();
      else {
        try {
          curText = await fs.promises.readFile(rec.file, 'utf8');
        } catch (e) {
          if (e.code !== 'ENOENT') continue;
        }
      }
      const fileGone = curText === null;
      const baseLines = core.splitLines(rec.existed ? rec.content : '');
      const curLines = core.splitLines(fileGone ? '' : curText);
      const hunks = core.diffLines(baseLines, curLines);
      if (!hunks.length && !(rec.existed && fileGone)) {
        removeStore(storePath); // nothing left to review
        continue;
      }
      next.set(rec.file, {
        file: rec.file,
        storePath,
        existed: !!rec.existed,
        viaBash: rec.source === 'bash',
        baseText: rec.existed ? rec.content : '',
        baseLines,
        curLines,
        hunks,
        fileGone,
        ...core.stats(hunks),
      });
    }
    this.entries = next;
    this._emitter.fire();
  }

  async _writeBase(entry, lines) {
    const rec = JSON.parse(await fs.promises.readFile(entry.storePath, 'utf8'));
    rec.content = lines.join(entry.existed ? core.detectEol(entry.baseText) : '\n');
    rec.existed = true; // part of a created file was kept, so "undo file" must not delete it any more
    const tmp = entry.storePath + '.' + process.pid + '.tmp';
    await fs.promises.writeFile(tmp, JSON.stringify(rec));
    await fs.promises.rename(tmp, entry.storePath);
  }

  async keepHunk(file, key) {
    await this.refresh();
    const e = this.entries.get(file);
    const h = e && e.hunks.find((x) => core.hunkKey(x) === key);
    if (!h) return moved();
    await this._writeBase(e, core.keepHunk(e.baseLines, e.curLines, h));
    await this.refresh();
  }

  async keepFile(file) {
    const e = this.entries.get(file);
    if (!e) return;
    removeStore(e.storePath);
    await this.refresh();
  }

  async undoHunk(file, key) {
    await this.refresh();
    const e = this.entries.get(file);
    if (!e) return moved();
    if (e.fileGone || (!e.existed && e.hunks.length === 1)) return this.undoFile(file);

    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const curLines = core.splitLines(doc.getText());
    const h = core.diffLines(e.baseLines, curLines).find((x) => core.hunkKey(x) === key);
    if (!h) return moved();
    const ed = core.undoEdit(e.baseLines, curLines, h);
    const eol = doc.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    const text = (ed.leadingBreak ? eol : '') + ed.lines.join(eol) + (ed.trailingBreak ? eol : '');
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(ed.start[0], ed.start[1], ed.end[0], ed.end[1]), text);
    if (await vscode.workspace.applyEdit(edit)) await doc.save();
    await this.refresh();
  }

  async undoFile(file, { confirm = true } = {}) {
    const e = this.entries.get(file);
    if (!e) return;
    const uri = vscode.Uri.file(file);
    if (!e.existed) {
      if (confirm) {
        const yes = 'Move to Trash';
        const pick = await vscode.window.showWarningMessage(`"${path.basename(file)}" was created by Claude. Move it to the trash?`, { modal: true }, yes);
        if (pick !== yes) return;
      }
      try {
        await vscode.workspace.fs.delete(uri, { useTrash: true });
      } catch {
        await vscode.workspace.fs.delete(uri, { useTrash: false });
      }
    } else if (e.fileGone) {
      await fs.promises.writeFile(file, e.baseText);
    } else {
      const doc = await vscode.workspace.openTextDocument(uri);
      const all = doc.validateRange(new vscode.Range(0, 0, Number.MAX_SAFE_INTEGER, 0));
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, all, e.baseText);
      if (!(await vscode.workspace.applyEdit(edit))) return;
      await doc.save();
    }
    removeStore(e.storePath);
    await this.refresh();
  }
}

function moved() {
  vscode.window.setStatusBarMessage('GPOC: that change is no longer there', 3000);
}

// ------------------------------------------------------------------ editor UI

function removedMarkdown(entry, h, languageId) {
  const lines = entry.baseLines.slice(h.baseStart, h.baseStart + h.baseCount);
  const shown = lines.slice(0, 40);
  if (lines.length > shown.length) shown.push(`… ${lines.length - shown.length} more line(s)`);
  const md = new vscode.MarkdownString();
  md.appendMarkdown('**Before Claude’s edit**\n');
  md.appendCodeblock(shown.join('\n'), languageId);
  return md;
}

function createDecorations() {
  // Soft tints with a thin edge, matching the removed-line blocks (src/insetHtml.js).
  const added = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    light: { backgroundColor: 'rgba(26, 127, 75, 0.10)', borderColor: 'rgba(26, 127, 75, 0.60)' },
    dark: { backgroundColor: 'rgba(52, 168, 110, 0.14)', borderColor: 'rgba(52, 168, 110, 0.75)' },
    borderStyle: 'solid',
    borderWidth: '0 0 0 2px',
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Full,
  });
  // The part of an edited line that actually differs from the old line.
  const addedWord = vscode.window.createTextEditorDecorationType({
    light: { backgroundColor: 'rgba(26, 127, 75, 0.24)' },
    dark: { backgroundColor: 'rgba(52, 168, 110, 0.30)' },
    borderRadius: '2px',
  });
  // Only used where removed lines cannot be drawn inside the editor.
  const removed = vscode.window.createTextEditorDecorationType({
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Full,
    after: {
      margin: '0 0 0 2em',
      color: 'rgba(229, 83, 75, 0.9)',
    },
  });
  return { added, addedWord, removed };
}

function decorate(review, deco, inline) {
  for (const editor of vscode.window.visibleTextEditors) {
    const doc = editor.document;
    const entry = doc.uri.scheme === 'file' ? review.entries.get(canon(doc.uri.fsPath)) : undefined;
    const added = [];
    const words = [];
    const removed = [];
    if (entry && !entry.fileGone) {
      const lastLine = Math.max(0, doc.lineCount - 1);
      for (const h of entry.hunks) {
        const hover = !inline && h.baseCount > 0 ? removedMarkdown(entry, h, doc.languageId) : undefined;
        for (let i = h.curStart; i < h.curStart + h.curCount && i <= lastLine; i++) {
          added.push({ range: new vscode.Range(i, 0, i, 0), hoverMessage: hover });
        }
        for (const c of core.innerChanges(entry.baseLines, entry.curLines, h)) {
          if (c.curLine > lastLine) continue;
          const end = entry.curLines[c.curLine].length - c.suffix;
          if (end > c.prefix) words.push({ range: new vscode.Range(c.curLine, c.prefix, c.curLine, end) });
        }
        if (!inline && h.baseCount > 0) {
          const anchor = Math.min(h.curStart, lastLine);
          const label = h.curCount > 0 ? `−${h.baseCount}` : `− ${h.baseCount} line${h.baseCount === 1 ? '' : 's'} removed here`;
          removed.push({ range: doc.lineAt(anchor).range, hoverMessage: hover, renderOptions: { after: { contentText: label } } });
        }
      }
    }
    editor.setDecorations(deco.added, added);
    editor.setDecorations(deco.addedWord, words);
    editor.setDecorations(deco.removed, removed);
  }
}

class LensProvider {
  constructor(review, inline) {
    this.review = review;
    this.inline = inline; // () => true while buttons are drawn inside the editor instead
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeCodeLenses = this._emitter.event;
    review.onDidChange(() => this._emitter.fire());
  }

  provideCodeLenses(doc) {
    if (doc.uri.scheme !== 'file' || this.inline()) return [];
    const e = this.review.entries.get(canon(doc.uri.fsPath));
    if (!e || e.fileGone) return [];
    const lenses = [];
    const top = new vscode.Range(0, 0, 0, 0);
    const n = e.hunks.length;
    lenses.push(
      new vscode.CodeLens(top, { title: `Claude: ${n} change${n === 1 ? '' : 's'}  +${e.added} −${e.removed}`, command: 'gpoc.openDiff', arguments: [e.file], tooltip: 'Open diff against the state before Claude’s edits' }),
      new vscode.CodeLens(top, { title: 'Keep File', command: 'gpoc.keepFile', arguments: [e.file] }),
      new vscode.CodeLens(top, { title: 'Undo File', command: 'gpoc.undoFile', arguments: [e.file] })
    );
    const lastLine = Math.max(0, doc.lineCount - 1);
    for (const h of e.hunks) {
      const line = Math.min(h.curStart, lastLine);
      const range = new vscode.Range(line, 0, line, 0);
      const key = core.hunkKey(h);
      lenses.push(
        new vscode.CodeLens(range, { title: '$(check) Keep', command: 'gpoc.keepHunk', arguments: [e.file, key], tooltip: 'Accept this change' }),
        new vscode.CodeLens(range, { title: '$(discard) Undo', command: 'gpoc.undoHunk', arguments: [e.file, key], tooltip: 'Restore the lines from before Claude’s edit' })
      );
    }
    return lenses;
  }
}

class TreeProvider {
  constructor(review) {
    this.review = review;
    this._emitter = new vscode.EventEmitter();
    this.onDidChangeTreeData = this._emitter.event;
    review.onDidChange(() => this._emitter.fire());
  }

  getChildren(el) {
    if (!el) {
      return [...this.review.entries.values()].sort((a, b) => a.file.localeCompare(b.file)).map((e) => ({ type: 'file', file: e.file }));
    }
    if (el.type !== 'file') return [];
    const e = this.review.entries.get(el.file);
    if (!e || e.fileGone) return [];
    return e.hunks.map((h) => ({ type: 'hunk', file: e.file, key: core.hunkKey(h), hunk: h }));
  }

  getTreeItem(el) {
    if (el.type === 'hunk') {
      const h = el.hunk;
      const item = new vscode.TreeItem(`Line ${h.curStart + 1}`, vscode.TreeItemCollapsibleState.None);
      item.description = `+${h.curCount} −${h.baseCount}`;
      item.contextValue = 'hunk';
      item.iconPath = new vscode.ThemeIcon(h.curCount === 0 ? 'diff-removed' : h.baseCount === 0 ? 'diff-added' : 'diff-modified');
      item.command = { command: 'gpoc.reveal', title: 'Go to Change', arguments: [el.file, el.key] };
      return item;
    }
    const e = this.review.entries.get(el.file);
    const item = new vscode.TreeItem(vscode.Uri.file(el.file), vscode.TreeItemCollapsibleState.Expanded);
    item.contextValue = 'file';
    if (e) {
      const rel = vscode.workspace.asRelativePath(path.dirname(el.file), false);
      const state = e.fileGone ? 'deleted' : e.existed ? '' : 'new';
      item.description = [rel === path.dirname(el.file) ? '' : rel, `+${e.added} −${e.removed}`, state, e.viaBash ? 'via Bash' : ''].filter(Boolean).join('  ');
      if (e.viaBash) item.tooltip = `${el.file}\nChanged by a Bash command that Claude ran`;
      item.command = { command: 'gpoc.reveal', title: 'Go to Change', arguments: [el.file, e.hunks[0] ? core.hunkKey(e.hunks[0]) : undefined] };
    }
    return item;
  }
}

class BaseContent {
  constructor(review) {
    this.review = review;
    this._emitter = new vscode.EventEmitter();
    this.onDidChange = this._emitter.event;
    this._seen = new Set();
    review.onDidChange(() => {
      for (const u of this._seen) this._emitter.fire(vscode.Uri.parse(u));
    });
  }

  provideTextDocumentContent(uri) {
    this._seen.add(uri.toString());
    const e = this.review.entries.get(uri.path);
    return e ? e.baseText : '';
  }
}

// ----------------------------------------------------------------- hook setup

/** Copies the hook scripts out of the extension, so the hook command survives extension updates. */
function syncHookScript(context) {
  const srcDir = path.join(context.extensionPath, 'hook');
  fs.mkdirSync(HOOK_DIR, { recursive: true });
  for (const name of fs.readdirSync(srcDir)) {
    if (!name.endsWith('.js')) continue;
    const body = fs.readFileSync(path.join(srcDir, name));
    const dest = path.join(HOOK_DIR, name);
    let same = false;
    try {
      same = fs.readFileSync(dest).equals(body);
    } catch {
      // not there yet
    }
    if (!same) {
      // Through a rename, so a hook that is starting right now never reads half a file.
      const tmp = dest + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, dest);
    }
  }
  fs.mkdirSync(BASE_DIR, { recursive: true });
}

function hookCommand() {
  let node = '';
  try {
    node = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['node'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
  } catch {
    // no node on PATH
  }
  if (node && fs.existsSync(node)) return `"${node}" "${HOOK_DEST}"`;
  // Fall back to the editor's own runtime.
  return `ELECTRON_RUN_AS_NODE=1 "${process.execPath}" "${HOOK_DEST}"`;
}

function settingsTargets() {
  const targets = (vscode.workspace.workspaceFolders || []).map((f) => ({
    label: `This project: ${f.name}`,
    description: '.claude/settings.local.json',
    file: path.join(f.uri.fsPath, '.claude', 'settings.local.json'),
  }));
  targets.push({ label: 'All projects', description: '~/.claude/settings.json', file: path.join(os.homedir(), '.claude', 'settings.json') });
  return targets;
}

/** Reads a settings file, lets fn change the object, writes it back only if fn returned true. */
function editSettings(file, fn) {
  let settings = {};
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf8');
    if (text.trim()) {
      try {
        settings = JSON.parse(text);
      } catch {
        throw new Error(`${file} is not valid JSON; it was left unchanged.`);
      }
    }
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${file} does not contain a settings object; it was left unchanged.`);
  const changed = fn(settings);
  if (changed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  }
  return changed;
}

function hooksInstalledSomewhere() {
  return settingsTargets().some((t) => {
    try {
      return hooksCfg.hasHooks(JSON.parse(fs.readFileSync(t.file, 'utf8')));
    } catch {
      return false;
    }
  });
}

/** Settings files whose hooks were installed by a version without Bash capture. */
function outdatedTargets() {
  return settingsTargets().filter((t) => {
    try {
      return hooksCfg.needsUpdate(JSON.parse(fs.readFileSync(t.file, 'utf8')));
    } catch {
      return false;
    }
  });
}

function updateHooks(targets) {
  const updated = [];
  for (const t of targets) {
    try {
      if (editSettings(t.file, (s) => hooksCfg.addHooks(s, hooksCfg.currentCommand(s) || hookCommand()))) updated.push(t.description);
    } catch (e) {
      vscode.window.showErrorMessage('GPOC: ' + e.message);
    }
  }
  if (updated.length) vscode.window.showInformationMessage(`Hooks updated in ${updated.join(', ')}. Start a new Claude Code session for them to take effect.`);
}

function updateHooksContext() {
  vscode.commands.executeCommand('setContext', 'gpoc.hooksInstalled', hooksInstalledSomewhere());
}

async function installHooks(context) {
  syncHookScript(context);
  const pick = await vscode.window.showQuickPick(settingsTargets(), { placeHolder: 'Where should the Claude Code hooks be installed?' });
  if (!pick) return;
  try {
    const changed = editSettings(pick.file, (s) => hooksCfg.addHooks(s, hookCommand()));
    vscode.window.showInformationMessage(
      changed ? `Hooks installed in ${pick.description}. Start a new Claude Code session for them to take effect.` : `Hooks were already installed in ${pick.description}.`
    );
  } catch (e) {
    vscode.window.showErrorMessage('GPOC: ' + e.message);
  }
  updateHooksContext();
}

async function removeHooks() {
  const removedFrom = [];
  for (const t of settingsTargets()) {
    try {
      if (fs.existsSync(t.file) && editSettings(t.file, (s) => hooksCfg.removeHooks(s))) removedFrom.push(t.description);
    } catch (e) {
      vscode.window.showErrorMessage('GPOC: ' + e.message);
    }
  }
  updateHooksContext();
  vscode.window.showInformationMessage(removedFrom.length ? `Hooks removed from ${removedFrom.join(', ')}.` : 'No GPOC hooks were installed.');
}

// ------------------------------------------------------------------ activation

function activate(context) {
  log = vscode.window.createOutputChannel('GPOC');
  context.subscriptions.push(log);
  try {
    syncHookScript(context);
  } catch (e) {
    log.appendLine('could not prepare hook script: ' + e);
  }

  const review = new Review();
  const deco = createDecorations();
  const tree = new TreeProvider(review);
  const view = vscode.window.createTreeView('gpoc.changes', { treeDataProvider: tree, showCollapseAll: true });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'gpoc.changes.focus';

  // Tree items pass themselves, code lenses pass (file, key), editor title buttons
  // pass the document's uri, and the command palette and key bindings pass nothing.
  const activeFile = () => {
    const ed = vscode.window.activeTextEditor;
    return ed && ed.document.uri.scheme === 'file' ? canon(ed.document.uri.fsPath) : undefined;
  };
  const args = (a, b) => {
    if (a instanceof vscode.Uri) return { file: canon(a.fsPath) };
    if (a && typeof a === 'object') return { file: a.file, key: a.key };
    return { file: a || activeFile(), key: b };
  };
  const run = (fn) => async (a, b) => {
    try {
      await fn(args(a, b));
    } catch (e) {
      log.appendLine(String(e && e.stack ? e.stack : e));
      vscode.window.showErrorMessage('GPOC: ' + (e && e.message ? e.message : e));
    }
  };

  /** The change the cursor is in, or else the next one below it (wrapping to the first). */
  const hunkAtCursor = (file) => {
    const e = review.entries.get(file);
    const ed = vscode.window.activeTextEditor;
    if (!e || !e.hunks.length || !ed) return undefined;
    const line = ed.selection.active.line;
    return e.hunks.find((h) => line >= h.curStart - 1 && line < h.curStart + Math.max(h.curCount, 1)) || e.hunks.find((h) => h.curStart >= line) || e.hunks[0];
  };

  const goTo = async (file, h) => {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    const line = Math.min(h.curStart, Math.max(0, doc.lineCount - 1));
    const pos = new vscode.Position(line, 0);
    insets.allowMove();
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  };

  const step = (dir) => async ({ file }) => {
    const e = review.entries.get(file);
    const ed = vscode.window.activeTextEditor;
    if (!e || e.fileGone || !e.hunks.length) return;
    const line = ed && canon(ed.document.uri.fsPath) === file ? ed.selection.active.line : -1;
    let h;
    if (dir > 0) h = e.hunks.find((x) => x.curStart > line) || e.hunks[0];
    else h = [...e.hunks].reverse().find((x) => x.curStart < line) || e.hunks[e.hunks.length - 1];
    await goTo(file, h);
  };

  const guarded = (fn) => (file, key) => run(fn)(file, key);
  const insets = new Insets(
    review,
    {
      keep: guarded(({ file, key }) => review.keepHunk(file, key)),
      undo: guarded(({ file, key }) => review.undoHunk(file, key)),
      keepFile: guarded(({ file }) => review.keepFile(file)),
      undoFile: guarded(({ file }) => review.undoFile(file)),
      next: guarded(step(1)),
      prev: guarded(step(-1)),
      diff: guarded((a) => openDiff(a)),
    },
    (uri) => canon(uri.fsPath),
    context.extension
  );
  insets.onJump = (from, to) => log.appendLine(`view jumped from line ${from + 1} to line ${to + 1} when blocks were added; put back`);
  insets.onError = (e) => log.appendLine('inline blocks failed: ' + (e && e.stack ? e.stack : e));
  log.appendLine(insets.available ? 'inline blocks: on' : 'inline blocks: off (the editor feature is not enabled for this extension)');

  const updateActiveContext = () => {
    const file = activeFile();
    const e = file && review.entries.get(file);
    vscode.commands.executeCommand('setContext', 'gpoc.activeFileHasChanges', !!e && !e.fileGone);
  };

  const redraw = () => {
    decorate(review, deco, insets.available);
    insets.update();
    updateActiveContext();
  };

  review.onDidChange(() => {
    redraw();
    const files = review.entries.size;
    let added = 0;
    let removed = 0;
    for (const e of review.entries.values()) {
      added += e.added;
      removed += e.removed;
    }
    vscode.commands.executeCommand('setContext', 'gpoc.hasChanges', files > 0);
    view.badge = files ? { value: files, tooltip: `${files} file(s) changed by Claude` } : undefined;
    if (files) {
      status.text = `$(diff) Claude: ${files} file${files === 1 ? '' : 's'} +${added} −${removed}`;
      status.tooltip = 'Changes by Claude Code waiting for review';
      status.show();
    } else {
      status.hide();
    }
  });

  const reveal = async ({ file, key }) => {
    const e = review.entries.get(file);
    if (!e || e.fileGone) return;
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const editor = await vscode.window.showTextDocument(doc, { preview: false });
    const h = e.hunks.find((x) => core.hunkKey(x) === key) || e.hunks[0];
    if (!h) return;
    const line = Math.min(h.curStart, Math.max(0, doc.lineCount - 1));
    const pos = new vscode.Position(line, 0);
    insets.allowMove();
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  };

  const atCursor = (fn) => async ({ file }) => {
    const h = hunkAtCursor(file);
    if (h) await fn(file, core.hunkKey(h));
  };

  async function openDiff({ file }) {
    const e = review.entries.get(file);
    if (!e || e.fileGone) return;
    const left = vscode.Uri.from({ scheme: SCHEME, path: file });
    await vscode.commands.executeCommand('vscode.diff', left, vscode.Uri.file(file), `${path.basename(file)} — Claude changes`);
  }

  const undoAll = async () => {
    const entries = [...review.entries.values()];
    if (!entries.length) return;
    const created = entries.filter((e) => !e.existed).length;
    const yes = 'Undo All';
    const detail = created ? `${created} file(s) created by Claude will be moved to the trash.` : undefined;
    const pick = await vscode.window.showWarningMessage(`Undo Claude’s changes in ${entries.length} file(s)?`, { modal: true, detail }, yes);
    if (pick !== yes) return;
    for (const e of entries) await review.undoFile(e.file, { confirm: false });
  };

  const keepAll = async () => {
    for (const e of [...review.entries.values()]) removeStore(e.storePath);
    await review.refresh();
  };

  context.subscriptions.push(
    view,
    status,
    deco.added,
    deco.addedWord,
    deco.removed,
    insets,
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, new LensProvider(review, () => insets.available)),
    vscode.commands.registerCommand('gpoc.nextChange', run(step(1))),
    vscode.commands.registerCommand('gpoc.prevChange', run(step(-1))),
    vscode.commands.registerCommand('gpoc.keepAtCursor', run(atCursor((file, key) => review.keepHunk(file, key)))),
    vscode.commands.registerCommand('gpoc.undoAtCursor', run(atCursor((file, key) => review.undoHunk(file, key)))),
    vscode.commands.registerCommand('gpoc.enableInline', () => enableInline(context)),
    vscode.window.onDidChangeActiveTextEditor(() => updateActiveContext()),
    vscode.window.tabGroups.onDidChangeTabs(() => insets.update()),
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, new BaseContent(review)),
    vscode.commands.registerCommand('gpoc.keepHunk', run(({ file, key }) => review.keepHunk(file, key))),
    vscode.commands.registerCommand('gpoc.undoHunk', run(({ file, key }) => review.undoHunk(file, key))),
    vscode.commands.registerCommand('gpoc.keepFile', run(({ file }) => review.keepFile(file))),
    vscode.commands.registerCommand('gpoc.undoFile', run(({ file }) => review.undoFile(file))),
    vscode.commands.registerCommand('gpoc.keepAll', run(keepAll)),
    vscode.commands.registerCommand('gpoc.undoAll', run(undoAll)),
    vscode.commands.registerCommand('gpoc.openDiff', run(openDiff)),
    vscode.commands.registerCommand('gpoc.reveal', run(reveal)),
    vscode.commands.registerCommand('gpoc.refresh', run(() => review.refresh())),
    vscode.commands.registerCommand('gpoc.installHooks', () => installHooks(context)),
    vscode.commands.registerCommand('gpoc.removeHooks', () => removeHooks()),
    vscode.window.onDidChangeVisibleTextEditors(() => redraw()),
    vscode.workspace.onDidChangeWorkspaceFolders(() => review.schedule()),
    vscode.workspace.onDidSaveTextDocument((d) => review.entries.has(canon(d.uri.fsPath)) && review.schedule()),
    vscode.workspace.onDidChangeTextDocument((ev) => {
      if (ev.document.uri.scheme === 'file' && ev.contentChanges.length && review.entries.has(canon(ev.document.uri.fsPath))) review.schedule(250);
    })
  );

  // Files changing on disk while they are not open in an editor.
  const fsWatcher = vscode.workspace.createFileSystemWatcher('**/*');
  const onFs = (uri) => review.entries.has(canon(uri.fsPath)) && review.schedule();
  context.subscriptions.push(fsWatcher, fsWatcher.onDidChange(onFs), fsWatcher.onDidDelete(onFs), fsWatcher.onDidCreate(onFs));

  // New baselines from the hook: watch the store, and poll its mtime as a safety net.
  try {
    const watcher = fs.watch(BASE_DIR, () => review.schedule());
    context.subscriptions.push({ dispose: () => watcher.close() });
  } catch (e) {
    log.appendLine('fs.watch unavailable: ' + e);
  }
  let lastMtime = 0;
  const poll = setInterval(() => {
    fs.stat(BASE_DIR, (err, st) => {
      if (!err && st.mtimeMs !== lastMtime) {
        lastMtime = st.mtimeMs;
        review.schedule();
      }
    });
  }, 2000);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });

  review.refresh();

  updateHooksContext();
  const outdated = outdatedTargets();
  if (outdated.length) {
    const update = 'Update Hooks';
    vscode.window
      .showInformationMessage(`GPOC can now show what Claude changes through Bash commands. The hooks in ${outdated.map((t) => t.description).join(', ')} need an update for that.`, update)
      .then((pick) => pick === update && updateHooks(outdated));
  }
  if (vscode.workspace.workspaceFolders && !hooksInstalledSomewhere() && !context.workspaceState.get('hooksPromptShown')) {
    context.workspaceState.update('hooksPromptShown', true);
    const install = 'Install Hooks';
    vscode.window
      .showInformationMessage('GPOC needs Claude Code hooks to see what Claude changes.', install)
      .then((pick) => pick === install && installHooks(context));
  }

  let enabledInArgv = false;
  try {
    enabledInArgv = argvFile.isEnabled(fs.readFileSync(argvPath(), 'utf8'), EXTENSION_ID);
  } catch {
    // no argv.json
  }
  if (!insets.available && enabledInArgv) {
    // Switched on, but this editor process started before that.
    if (!context.globalState.get('inlineRestartShown')) {
      context.globalState.update('inlineRestartShown', true);
      vscode.window.showInformationMessage('GPOC: removed lines and buttons inside the editor are switched on. Quit the editor completely (Cmd+Q) and open it again to see them.');
    }
  } else if (!insets.available && !context.globalState.get('inlinePromptShown')) {
    context.globalState.update('inlinePromptShown', true);
    const enable = 'Enable';
    vscode.window
      .showInformationMessage('GPOC can show removed lines and Keep / Undo buttons inside the editor. This uses an editor feature that is off by default.', enable, 'Not Now')
      .then((pick) => pick === enable && enableInline(context));
  }

  if (context.extensionMode === vscode.ExtensionMode.Development) devDriver(context, review, insets);
}

/** The editor's argv.json, e.g. ~/.cursor/argv.json or ~/.vscode/argv.json. */
function argvPath() {
  let folder = '.vscode';
  try {
    folder = JSON.parse(fs.readFileSync(path.join(vscode.env.appRoot, 'product.json'), 'utf8')).dataFolderName || folder;
  } catch {
    // keep the default
  }
  return path.join(os.homedir(), folder, 'argv.json');
}

async function enableInline(context) {
  const file = argvPath();
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // no argv.json yet
  }
  const manual = `Add this line inside ${file} and restart the editor:  "enable-proposed-api": ["${EXTENSION_ID}"]`;
  if (argvFile.isEnabled(text, EXTENSION_ID)) {
    vscode.window.showInformationMessage(`GPOC: already enabled in ${file}. Quit the editor completely (Cmd+Q) and open it again for it to take effect.`);
    return;
  }
  const next = argvFile.enable(text, EXTENSION_ID);
  if (next === null) {
    vscode.window.showWarningMessage('GPOC: could not change the file safely. ' + manual);
    return;
  }
  const yes = 'Add It';
  const pick = await vscode.window.showInformationMessage(
    `This adds one line to ${file} that lets GPOC draw inside the editor. Nothing else in the file changes. It takes effect after you quit the editor completely and open it again.`,
    { modal: true },
    yes
  );
  if (pick !== yes) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (text) fs.writeFileSync(file + '.gpoc-backup', text);
    fs.writeFileSync(file, next);
  } catch (e) {
    vscode.window.showErrorMessage(`GPOC: could not write ${file}: ${e.message}. ` + manual);
    return;
  }
  vscode.window.showInformationMessage('GPOC: done. Quit the editor completely (Cmd+Q) and open it again.');
}

/**
 * Development only: runs what is written to <home>/dev-cmd.json, so the extension
 * can be driven from a script without touching the mouse.
 *   { "command": "...", "args": [...] }  or  { "press": { "file": "...", "key": "hunk key or empty", "act": "keep" } }
 */
function devDriver(context, review, insets) {
  const file = path.join(HOME, 'dev-cmd.json');
  let last = '';
  try {
    last = fs.readFileSync(file, 'utf8'); // whatever is there was meant for an earlier window
  } catch {
    // no command yet
  }
  const timer = setInterval(() => {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return;
    }
    if (text === last) return;
    last = text;
    try {
      const cmd = JSON.parse(text);
      if (cmd.press) {
        const e = review.entries.get(cmd.press.file);
        const key = cmd.press.hunk === undefined ? cmd.press.key : e && e.hunks[cmd.press.hunk] && core.hunkKey(e.hunks[cmd.press.hunk]);
        log.appendLine('dev press ' + JSON.stringify(cmd.press) + ' -> ' + insets.press(cmd.press.file, key, cmd.press.act));
      } else if (cmd.open) {
        vscode.window.showTextDocument(vscode.Uri.file(cmd.open), { preview: false }).then(undefined, (e) => log.appendLine('dev open failed: ' + e));
      } else if (cmd.dump) {
        const state = {
          entries: [...review.entries.values()].map((e) => ({ file: e.file, hunks: e.hunks.map((h) => core.hunkKey(h)), added: e.added, removed: e.removed })),
          editors: vscode.window.visibleTextEditors.map((ed) => ({
            file: ed.document.uri.fsPath,
            dirty: ed.document.isDirty,
            lines: ed.document.lineCount,
            firstVisible: ed.visibleRanges[0] ? ed.visibleRanges[0].start.line : null,
            cursor: ed.selection.active.line,
            text: ed.document.getText().split('\n').slice(0, 24),
            insets: [...(insets.byEditor.get(ed) || new Map()).keys()].map((id) => id.split('|').slice(0, 3).join('|')),
          })),
          focused: vscode.window.state.focused,
        };
        fs.writeFileSync(path.join(HOME, 'dev-state.json'), JSON.stringify(state, null, 1));
      } else if (cmd.command) {
        vscode.commands.executeCommand(cmd.command, ...(cmd.args || [])).then(undefined, (e) => log.appendLine('dev command failed: ' + e));
      }
    } catch (e) {
      log.appendLine('dev-cmd: ' + e);
    }
  }, 300);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
}

function deactivate() {}

module.exports = { activate, deactivate };
