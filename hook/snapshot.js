#!/usr/bin/env node
'use strict';

// Claude Code hook.
// Edit / Write / MultiEdit / NotebookEdit:
//   PreToolUse  -> saves the file as it is before the edit (the "baseline")
//   PostToolUse -> marks the baseline as applied, so the editor shows the change
// Bash (see shadow.js):
//   PreToolUse  -> brings the shadow copy of the project up to date
//   PostToolUse / PostToolUseFailure -> files that differ from the shadow get a baseline
// It must never block or fail a tool call: every error is swallowed and it always exits 0.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 2 * 1024 * 1024;
const HOME = process.env.GPOC_HOME || path.join(os.homedir(), '.gpoc');
const BASE_DIR = path.join(HOME, 'baselines');

/** With GPOC_DEBUG=1 every hook run adds a line to <home>/debug.log. */
function debug(input, info) {
  if (!process.env.GPOC_DEBUG) return;
  try {
    const line = { t: new Date().toISOString(), event: input.hook_event_name, tool: input.tool_name, id: input.tool_use_id, ...info };
    fs.appendFileSync(path.join(HOME, 'debug.log'), JSON.stringify(line) + '\n');
  } catch {
    // logging is optional
  }
}

function runBash(input) {
  const shadow = require('./shadow');
  const started = Date.now();
  let info;
  try {
    info = input.hook_event_name === 'PreToolUse' ? shadow.before(input, HOME) : shadow.after(input, HOME);
  } catch (e) {
    info = { error: String(e && e.message ? e.message : e) };
  }
  debug(input, { ...info, ms: Date.now() - started });
}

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

function run(raw) {
  const input = JSON.parse(raw);
  if (input.tool_name === 'Bash') {
    if (['PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(input.hook_event_name)) runBash(input);
    return;
  }
  const toolInput = input.tool_input || {};
  let file = toolInput.file_path || toolInput.notebook_path;
  if (typeof file !== 'string' || !file) return;
  if (!path.isAbsolute(file)) file = path.resolve(input.cwd || process.cwd(), file);
  file = canon(file);

  const id = crypto.createHash('sha1').update(file).digest('hex');
  const snapshot = path.join(BASE_DIR, id + '.json');
  const applied = path.join(BASE_DIR, id + '.applied');

  if (input.hook_event_name === 'PostToolUse') {
    if (fs.existsSync(snapshot)) {
      // Written through a rename so the folder's mtime changes on every edit,
      // which is what the editor watches for.
      const tmp = applied + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, String(Date.now()));
      fs.renameSync(tmp, applied);
    }
    try {
      require('./shadow').noteEdited(file, input, HOME);
    } catch {
      // the shadow copy is only needed for Bash commands
    }
    debug(input, { file });
    return;
  }
  if (input.hook_event_name !== 'PreToolUse') return;

  // A baseline that was applied is still under review: keep it, so several edits
  // to one file are reviewed against the state before the first of them.
  if (fs.existsSync(snapshot) && fs.existsSync(applied)) return;

  let existed = false;
  let content = '';
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_BYTES) return;
    const buf = fs.readFileSync(file);
    if (buf.includes(0)) return; // binary
    existed = true;
    content = buf.toString('utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') return; // ENOENT: the tool is about to create the file
  }

  fs.mkdirSync(BASE_DIR, { recursive: true });
  const record = { version: 1, file, existed, content, createdAt: Date.now(), sessionId: input.session_id || null };
  const tmp = snapshot + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(record));
  fs.renameSync(tmp, snapshot);
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (raw += chunk));
process.stdin.on('end', () => {
  try {
    run(raw);
  } catch {
    // never get in the way of the edit
  }
  process.exit(0);
});
