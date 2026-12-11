'use strict';

// Captures what a Bash command changed.
//
// A Bash command can touch any file, so there is nothing to save in advance the
// way the Edit hook does. Instead a "shadow" copy of the project's files is kept
// under <home>/shadow/<project>/:
//   before the command  -> the shadow is brought up to date with the project
//   after the command   -> every file that differs from the shadow was changed by
//                          the command; its shadow copy becomes the review baseline
// Copies are made with a copy-on-write clone where the file system has one
// (APFS, btrfs, xfs), so they take no extra disk space there.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const MAX_BYTES = 2 * 1024 * 1024; // larger files are not reviewed
const MAX_FILES = 30000; // projects with more files than this are not captured
const MAX_REPORT = 200; // a command changing more files than this is a bulk operation, not reviewed
const SYNC_BUDGET_MS = 5000; // a hook run copies for at most this long, the next run continues
const PENDING_TTL_MS = 15 * 60 * 1000; // a command with no "after" event is forgotten after this
const LOCK_WAIT_MS = 8000;
const LOCK_STALE_MS = 30000;

// Used only where git cannot tell us what is ignored.
const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn', 'node_modules', 'bower_components', '.venv', 'venv', '__pycache__', '.mypy_cache',
  '.pytest_cache', '.tox', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.parcel-cache', '.gradle',
  '.idea', 'dist', 'build', 'out', 'target', 'coverage', 'Pods', 'DerivedData', '.gpoc',
]);

const BINARY_EXT = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'icns', 'bmp', 'tif', 'tiff', 'heic', 'psd', 'ai', 'sketch', 'fig',
  'pdf', 'zip', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'tar', 'jar', 'war', 'class', 'o', 'a', 'so',
  'dylib', 'dll', 'exe', 'bin', 'dmg', 'iso', 'pkg', 'mp3', 'mp4', 'm4a', 'mov', 'avi', 'mkv', 'webm', 'wav',
  'ogg', 'flac', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'sqlite', 'sqlite3', 'db', 'pyc', 'wasm', 'vsix', 'node',
]);

function sha1(s) {
  return crypto.createHash('sha1').update(s).digest('hex');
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

/** The folder whose files are captured, or null when it is not a sensible project folder. */
function projectRoot(input, env = process.env) {
  const dir = env.CLAUDE_PROJECT_DIR || input.cwd;
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
  const root = canon(dir);
  const home = canon(os.homedir());
  // The home folder itself, anything above it, or a drive root: far too much to copy.
  if (root === home || home.startsWith(root.endsWith(path.sep) ? root : root + path.sep)) return null;
  return root;
}

function storeDir(home, root) {
  return path.join(home, 'shadow', sha1(root));
}

function skippedByName(rel) {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  if (base === '.DS_Store') return true;
  const dot = base.lastIndexOf('.');
  return dot > 0 && BINARY_EXT.has(base.slice(dot + 1).toLowerCase());
}

function signature(st) {
  return `${st.mtimeMs}:${st.size}:${st.ino}`;
}

/**
 * Every reviewable file under root: Map of relative path ('/' separated) -> { sig, size }.
 * Returns null when there are more than MAX_FILES.
 * Inside a git repository git decides what is ignored; elsewhere a fixed list of folder names does.
 */
function listFiles(root) {
  const out = new Map();
  let over = false;

  const addFile = (rel, st) => {
    if (skippedByName(rel)) return;
    if (out.size >= MAX_FILES) {
      over = true;
      return;
    }
    out.set(rel, { sig: signature(st), size: st.size });
  };

  const walk = (rel, depth) => {
    if (over || depth > 40) return;
    let entries;
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (over) return;
      const child = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name)) walk(child, depth + 1);
      } else if (e.isFile()) {
        try {
          addFile(child, fs.lstatSync(path.join(root, child)));
        } catch {
          // gone in the meantime
        }
      }
    }
  };

  let listed = null;
  try {
    listed = execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      maxBuffer: 256 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 8000,
    })
      .toString('utf8')
      .split('\0');
  } catch {
    // not a git repository, or no git
  }

  if (!listed) {
    walk('', 0);
  } else {
    for (let rel of listed) {
      if (over) break;
      if (!rel || out.has(rel)) continue;
      if (rel.endsWith('/')) rel = rel.slice(0, -1); // an untracked nested repository
      let st;
      try {
        st = fs.lstatSync(path.join(root, rel));
      } catch {
        continue; // tracked but deleted
      }
      if (st.isFile()) addFile(rel, st);
      else if (st.isDirectory()) walk(rel, 1); // nested repository or submodule: git does not list its files
    }
  }
  return over ? null : out;
}

// ------------------------------------------------------------------- the store

function loadManifest(store, root) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(store, 'manifest.json'), 'utf8'));
    if (m && m.version === 1 && m.root === root && m.files && typeof m.files === 'object') return m;
  } catch {
    // none yet, or unreadable: start again
  }
  return { version: 1, root, partial: true, files: {} };
}

function saveManifest(store, manifest) {
  const file = path.join(store, 'manifest.json');
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(manifest));
  fs.renameSync(tmp, file);
}

function objectPath(store, rel) {
  return path.join(store, 'objects', sha1(rel));
}

function removeObject(store, rel) {
  try {
    fs.unlinkSync(objectPath(store, rel));
  } catch {
    // none
  }
}

function clone(src, dest) {
  const tmp = dest + '.' + process.pid + '.tmp';
  try {
    fs.copyFileSync(src, tmp, fs.constants.COPYFILE_FICLONE);
    fs.renameSync(tmp, dest);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // nothing was written
    }
    return false;
  }
}

/** Brings the shadow in line with `current`. Returns false if it ran out of time. */
function sync(root, store, manifest, current, deadline) {
  for (const [rel, st] of current) {
    const prev = manifest.files[rel];
    if (prev && prev.g === st.sig) continue;
    if (Date.now() > deadline) return false;
    if (st.size <= MAX_BYTES && clone(path.join(root, rel), objectPath(store, rel))) {
      manifest.files[rel] = { g: st.sig };
    } else {
      manifest.files[rel] = { g: st.sig, k: 1 }; // known, but no copy to compare with
      removeObject(store, rel);
    }
  }
  for (const rel of Object.keys(manifest.files)) {
    if (current.has(rel)) continue;
    delete manifest.files[rel];
    removeObject(store, rel);
  }
  return true;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Hook runs for one project take turns, so two of them never rewrite the shadow at once. */
function withLock(store, fn) {
  const lock = path.join(store, 'lock');
  const start = Date.now();
  let held = false;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      held = true;
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') break;
    }
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
        fs.rmdirSync(lock);
        continue;
      }
    } catch {
      continue; // released just now
    }
    if (Date.now() - start > LOCK_WAIT_MS) break;
    sleep(25);
  }
  try {
    return fn();
  } finally {
    if (held) {
      try {
        fs.rmdirSync(lock);
      } catch {
        // taken over as stale
      }
    }
  }
}

// Commands that have started and not yet finished, one file each.
function pendingDir(store) {
  return path.join(store, 'pending');
}

function livePending(store) {
  let names = [];
  try {
    names = fs.readdirSync(pendingDir(store));
  } catch {
    return [];
  }
  const live = [];
  for (const name of names) {
    const file = path.join(pendingDir(store), name);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > PENDING_TTL_MS) fs.unlinkSync(file);
      else live.push(name);
    } catch {
      // removed by its own "after" event
    }
  }
  return live;
}

function owner(input) {
  return JSON.stringify({ s: input.session_id || '', a: input.agent_id || '' });
}

/**
 * One agent runs its Bash commands one after another, so when it starts a new
 * command, an earlier one of its own that never reported back was denied at the
 * permission prompt. Forgetting it lets edits made by hand since then count as
 * the old state again.
 */
function dropOwnPending(store, input) {
  const mine = owner(input);
  let names = [];
  try {
    names = fs.readdirSync(pendingDir(store));
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(pendingDir(store), name);
    try {
      if (fs.readFileSync(file, 'utf8') === mine) fs.unlinkSync(file);
    } catch {
      // removed by its own "after" event
    }
  }
}

function commandId(input) {
  const id = input.tool_use_id || `${input.session_id || ''}:${(input.tool_input && input.tool_input.command) || ''}`;
  return sha1(String(id));
}

function prepareStore(store) {
  fs.mkdirSync(path.join(store, 'objects'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(pendingDir(store), { recursive: true, mode: 0o700 });
}

// --------------------------------------------------------------- review output

function isBinary(buf) {
  return buf.includes(0);
}

/**
 * Writes the review baseline the editor reads. A file that is already under
 * review keeps its older baseline. Returns true if a baseline was written.
 */
function writeBaseline(home, file, existed, content, input) {
  const dir = path.join(home, 'baselines');
  const id = sha1(file);
  const snapshot = path.join(dir, id + '.json');
  const applied = path.join(dir, id + '.applied');
  if (fs.existsSync(snapshot) && fs.existsSync(applied)) return false;
  fs.mkdirSync(dir, { recursive: true });
  const record = { version: 1, file, existed, content, createdAt: Date.now(), sessionId: input.session_id || null, source: 'bash' };
  let tmp = snapshot + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(record));
  fs.renameSync(tmp, snapshot);
  tmp = applied + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, String(Date.now()));
  fs.renameSync(tmp, applied);
  return true;
}

/** Files that differ from the shadow: [{ rel, kind: 'created' | 'modified' | 'deleted' }]. */
function detect(root, manifest, current) {
  const changes = [];
  for (const [rel, st] of current) {
    const prev = manifest.files[rel];
    if (!prev) {
      if (st.size <= MAX_BYTES) changes.push({ rel, kind: 'created' });
    } else if (prev.g !== st.sig && !prev.k && st.size <= MAX_BYTES) {
      changes.push({ rel, kind: 'modified' });
    }
  }
  for (const rel of Object.keys(manifest.files)) {
    if (current.has(rel) || manifest.files[rel].k) continue;
    if (fs.existsSync(path.join(root, rel))) continue; // still there: it became ignored, or is no longer a plain file
    changes.push({ rel, kind: 'deleted' });
  }
  return changes;
}

function report(home, root, store, changes, input) {
  let written = 0;
  for (const c of changes) {
    const file = path.join(root, c.rel);
    try {
      let before = null;
      let after = null;
      if (c.kind !== 'created') before = fs.readFileSync(objectPath(store, c.rel));
      if (c.kind !== 'deleted') after = fs.readFileSync(file);
      if ((before && isBinary(before)) || (after && isBinary(after))) continue;
      if (before && after && before.equals(after)) continue; // rewritten with the same content
      if (writeBaseline(home, file, c.kind !== 'created', before ? before.toString('utf8') : '', input)) written++;
    } catch {
      // unreadable: leave this file out
    }
  }
  return written;
}

// ------------------------------------------------------------------ hook events

/** PreToolUse for Bash. */
function before(input, home, env = process.env) {
  const root = projectRoot(input, env);
  if (!root) return { skipped: 'no project folder' };
  const current = listFiles(root);
  if (!current) return { skipped: 'too many files' };
  const store = storeDir(home, root);
  prepareStore(store);
  return withLock(store, () => {
    const manifest = loadManifest(store, root);
    // While another command is still running the shadow must stay as it is,
    // otherwise that command's changes so far would be taken for the old state.
    dropOwnPending(store, input);
    const others = livePending(store);
    if (manifest.partial || others.length === 0) {
      manifest.partial = !sync(root, store, manifest, current, Date.now() + SYNC_BUDGET_MS);
      saveManifest(store, manifest);
    }
    if (manifest.partial) return { skipped: 'shadow copy not complete yet' };
    fs.writeFileSync(path.join(pendingDir(store), commandId(input)), owner(input));
    return { ready: true, files: current.size };
  });
}

/** PostToolUse / PostToolUseFailure for Bash. */
function after(input, home, env = process.env) {
  const root = projectRoot(input, env);
  if (!root) return { skipped: 'no project folder' };
  const store = storeDir(home, root);
  if (!fs.existsSync(path.join(store, 'manifest.json'))) return { skipped: 'no shadow copy' };
  const current = listFiles(root);
  if (!current) return { skipped: 'too many files' };
  return withLock(store, () => {
    const manifest = loadManifest(store, root);
    const mine = path.join(pendingDir(store), commandId(input));
    const started = fs.existsSync(mine);
    const result = { changed: 0, written: 0 };
    if (started && !manifest.partial) {
      const changes = detect(root, manifest, current);
      result.changed = changes.length;
      if (changes.length > MAX_REPORT) result.skipped = 'bulk change';
      else result.written = report(home, root, store, changes, input);
    } else {
      result.skipped = started ? 'shadow copy not complete yet' : 'command start was not seen';
    }
    const done = sync(root, store, manifest, current, Date.now() + SYNC_BUDGET_MS);
    if (manifest.partial) manifest.partial = !done;
    saveManifest(store, manifest);
    try {
      fs.unlinkSync(mine);
    } catch {
      // was never there
    }
    return result;
  });
}

/**
 * After an Edit / Write: that change is reviewed through its own baseline, so the
 * shadow takes the new content and a later Bash command is not blamed for it.
 */
function noteEdited(file, input, home, env = process.env) {
  const root = projectRoot(input, env);
  if (!root) return;
  const store = storeDir(home, root);
  if (!fs.existsSync(path.join(store, 'manifest.json'))) return;
  const rel = path.relative(root, file).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
  withLock(store, () => {
    const manifest = loadManifest(store, root);
    if (!manifest.files[rel]) return; // not captured (ignored, new, or the copy is not complete)
    let st;
    try {
      st = fs.lstatSync(file);
    } catch {
      return;
    }
    if (!st.isFile() || st.size > MAX_BYTES) return;
    if (!clone(file, objectPath(store, rel))) return;
    manifest.files[rel] = { g: signature(st) };
    saveManifest(store, manifest);
  });
}

module.exports = { before, after, noteEdited, projectRoot, listFiles, storeDir, MAX_REPORT };
