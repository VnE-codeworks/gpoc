'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const core = require('../src/core');
const hooks = require('../src/hooks');

const L = (s) => core.splitLines(s);

// Rebuilds cur from base and hunks; proves the hunks describe the whole change.
function rebuild(base, cur, hunks) {
  const out = [];
  let b = 0;
  for (const h of hunks) {
    out.push(...base.slice(b, h.baseStart), ...cur.slice(h.curStart, h.curStart + h.curCount));
    b = h.baseStart + h.baseCount;
  }
  out.push(...base.slice(b));
  return out;
}

test('no change gives no hunks', () => {
  assert.deepEqual(core.diffLines(L('a\nb\n'), L('a\nb\n')), []);
});

test('rename in three places gives three one-line hunks', () => {
  const base = L('f total\nx\ny\nuse total\nz\nexport total\n');
  const cur = L('f cartTotal\nx\ny\nuse cartTotal\nz\nexport cartTotal\n');
  const hunks = core.diffLines(base, cur);
  assert.deepEqual(hunks, [
    { baseStart: 0, baseCount: 1, curStart: 0, curCount: 1 },
    { baseStart: 3, baseCount: 1, curStart: 3, curCount: 1 },
    { baseStart: 5, baseCount: 1, curStart: 5, curCount: 1 },
  ]);
  assert.deepEqual(core.stats(hunks), { added: 3, removed: 3 });
});

test('pure insertion and pure deletion', () => {
  assert.deepEqual(core.diffLines(L('a\nc'), L('a\nb\nc')), [{ baseStart: 1, baseCount: 0, curStart: 1, curCount: 1 }]);
  assert.deepEqual(core.diffLines(L('a\nb\nc'), L('a\nc')), [{ baseStart: 1, baseCount: 1, curStart: 1, curCount: 0 }]);
});

test('undo one hunk leaves the others; keep one hunk leaves the others pending', () => {
  const base = L('f total\nx\nuse total\nz\n');
  const cur = L('f cartTotal\nx\nuse cartTotal\nz\n');
  const [first, second] = core.diffLines(base, cur);

  const afterUndo = core.undoHunk(base, cur, second);
  assert.deepEqual(afterUndo, L('f cartTotal\nx\nuse total\nz\n'));
  assert.equal(core.diffLines(base, afterUndo).length, 1);

  const baseAfterKeep = core.keepHunk(base, cur, first);
  assert.deepEqual(core.diffLines(baseAfterKeep, cur), [second]);
});

test('undoEdit handles hunks at the very end and the very start', () => {
  const cases = [
    ['a\nb', 'a'], // deleted last line, no trailing newline
    ['a\nb\n', 'a\n'],
    ['a', 'a\nb'], // added last line
    ['a\nb', ''], // everything deleted
    ['', 'a\nb'], // everything added
    ['x\na', 'a'], // deleted first line
    ['a', 'x\na'],
    ['a\nb\nc', 'a\nB\nc'],
    ['a\nb\nc', 'a\nb\nC'],
  ];
  for (const [b, c] of cases) {
    const base = L(b);
    const cur = L(c);
    for (const h of core.diffLines(base, cur)) {
      assert.deepEqual(core.applyEdit(cur, core.undoEdit(base, cur, h)), core.undoHunk(base, cur, h), `${JSON.stringify(b)} -> ${JSON.stringify(c)}`);
    }
  }
});

test('random edits: hunks rebuild the file, keep-all and undo-all converge', () => {
  let seed = 12345;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let round = 0; round < 400; round++) {
    const base = Array.from({ length: rnd(30) }, () => 'l' + rnd(6));
    const cur = base.slice();
    for (let e = rnd(6); e > 0; e--) {
      const at = rnd(cur.length + 1);
      if (rnd(2)) cur.splice(at, rnd(3), ...Array.from({ length: rnd(3) }, () => 'n' + rnd(6)));
      else cur.splice(at, rnd(3));
    }
    if (rnd(4) === 0) base.push('');
    if (rnd(4) === 0) cur.push('');
    if (base.length === 0) base.push('');
    if (cur.length === 0) cur.push('');

    const hunks = core.diffLines(base, cur);
    assert.deepEqual(rebuild(base, cur, hunks), cur);
    for (let i = 1; i < hunks.length; i++) {
      assert.ok(hunks[i].baseStart > hunks[i - 1].baseStart + hunks[i - 1].baseCount - 1 + 0);
      assert.ok(hunks[i].curStart >= hunks[i - 1].curStart + hunks[i - 1].curCount);
    }

    // Undo hunks one at a time (always the first remaining) until nothing is left.
    let c = cur.slice();
    for (let guard = 0; guard < 100; guard++) {
      const hs = core.diffLines(base, c);
      if (!hs.length) break;
      const viaEdit = core.applyEdit(c, core.undoEdit(base, c, hs[0]));
      const viaLines = core.undoHunk(base, c, hs[0]);
      assert.deepEqual(viaEdit, viaLines);
      c = viaLines;
    }
    assert.deepEqual(c, base);

    // Keep hunks one at a time until the baseline equals the current text.
    let b = base.slice();
    for (let guard = 0; guard < 100; guard++) {
      const hs = core.diffLines(b, cur);
      if (!hs.length) break;
      b = core.keepHunk(b, cur, hs[hs.length - 1]);
    }
    assert.deepEqual(b, cur);
  }
});

test('large rewrite falls back to a single hunk and still rebuilds', () => {
  const base = Array.from({ length: 5000 }, (_, i) => 'a' + i);
  const cur = Array.from({ length: 5000 }, (_, i) => 'b' + i);
  const hunks = core.diffLines(base, cur);
  assert.equal(hunks.length, 1);
  assert.deepEqual(rebuild(base, cur, hunks), cur);
});

test('hooks: add is idempotent, keeps other hooks, remove restores', () => {
  const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] };
  const settings = { permissions: { allow: ['x'] }, hooks: { PreToolUse: [other] } };
  const cmd = '"node" "/home/u/.gpoc/hook/snapshot.js"';
  assert.equal(hooks.hasHooks(settings), false);
  assert.equal(hooks.addHooks(settings, cmd), true);
  assert.equal(hooks.addHooks(settings, cmd), false);
  assert.equal(hooks.hasHooks(settings), true);
  assert.equal(settings.hooks.PreToolUse.length, 2);
  assert.equal(settings.hooks.PostToolUse.length, 1);
  assert.equal(hooks.addHooks(settings, cmd.replace('"node"', '"/opt/node"')), true); // path update
  assert.equal(settings.hooks.PreToolUse.length, 2);
  assert.equal(hooks.removeHooks(settings), true);
  assert.deepEqual(settings, { permissions: { allow: ['x'] }, hooks: { PreToolUse: [other] } });
});

test('hooks: an install from before Bash capture is recognised and updated in place', () => {
  const cmd = '"node" "/home/u/.gpoc/hook/snapshot.js"';
  const legacy = () => ({ matcher: 'Edit|Write|MultiEdit|NotebookEdit', hooks: [{ type: 'command', command: cmd, timeout: 10 }] });
  const settings = { hooks: { PreToolUse: [legacy()], PostToolUse: [legacy()] } };
  assert.equal(hooks.hasHooks(settings), true);
  assert.equal(hooks.needsUpdate(settings), true);
  assert.equal(hooks.addHooks(settings, hooks.currentCommand(settings)), true);
  assert.equal(hooks.needsUpdate(settings), false);
  assert.equal(settings.hooks.PreToolUse.length, 1);
  assert.equal(settings.hooks.PreToolUse[0].matcher, 'Edit|Write|MultiEdit|NotebookEdit|Bash');
  assert.equal(settings.hooks.PostToolUse[0].hooks[0].timeout, 30);
  assert.equal(settings.hooks.PostToolUseFailure[0].matcher, 'Bash');
  assert.equal(hooks.removeHooks(settings), true);
  assert.deepEqual(settings, {});
  assert.equal(hooks.needsUpdate({}), false);
});

test('hooks: entries written under the old name are taken over, not duplicated', () => {
  const old = '"node" "/home/u/.vnecode-review/hook/snapshot.js"';
  const cmd = '"node" "/home/u/.gpoc/hook/snapshot.js"';
  const group = (matcher) => ({ matcher, hooks: [{ type: 'command', command: old, timeout: 30 }] });
  const settings = {
    hooks: {
      PreToolUse: [group('Edit|Write|MultiEdit|NotebookEdit|Bash')],
      PostToolUse: [group('Edit|Write|MultiEdit|NotebookEdit|Bash')],
      PostToolUseFailure: [group('Bash')],
    },
  };
  assert.equal(hooks.hasHooks(settings), true);
  assert.equal(hooks.needsUpdate(settings), true);
  assert.equal(hooks.currentCommand(settings), undefined);
  assert.equal(hooks.addHooks(settings, cmd), true);
  assert.equal(hooks.needsUpdate(settings), false);
  for (const ev of Object.keys(settings.hooks)) {
    assert.equal(settings.hooks[ev].length, 1);
    assert.equal(settings.hooks[ev][0].hooks[0].command, cmd);
  }
  assert.equal(hooks.currentCommand(settings), cmd);
});

test('hook script: snapshots before the edit, marks applied after, keeps the first baseline', () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gpoc-')));
  const home = path.join(tmp, 'home');
  const file = path.join(tmp, 'a.txt');
  const script = path.join(__dirname, '..', 'hook', 'snapshot.js');
  const run = (event, target) =>
    execFileSync(process.execPath, [script], {
      input: JSON.stringify({ hook_event_name: event, tool_name: 'Edit', cwd: tmp, tool_input: { file_path: target } }),
      env: { ...process.env, GPOC_HOME: home },
    });
  const records = () =>
    fs
      .readdirSync(path.join(home, 'baselines'))
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(home, 'baselines', f), 'utf8')));

  fs.writeFileSync(file, 'one\n');
  run('PreToolUse', file);
  assert.deepEqual(records().map((r) => [r.file, r.existed, r.content]), [[file, true, 'one\n']]);

  // Edit was denied (no PostToolUse); the next attempt takes a fresh snapshot.
  fs.writeFileSync(file, 'user edit\n');
  run('PreToolUse', file);
  assert.equal(records()[0].content, 'user edit\n');

  fs.writeFileSync(file, 'two\n');
  run('PostToolUse', file);
  assert.equal(fs.readdirSync(path.join(home, 'baselines')).filter((f) => f.endsWith('.applied')).length, 1);

  // A second edit while the first is still under review keeps the original baseline.
  run('PreToolUse', file);
  assert.equal(records()[0].content, 'user edit\n');

  // A file that does not exist yet is recorded as created.
  const created = path.join(tmp, 'new.txt');
  run('PreToolUse', created);
  assert.ok(records().some((r) => r.file === created && r.existed === false));

  // Garbage input must not fail.
  execFileSync(process.execPath, [script], { input: 'not json', env: { ...process.env, GPOC_HOME: home } });
  fs.rmSync(tmp, { recursive: true, force: true });
});
