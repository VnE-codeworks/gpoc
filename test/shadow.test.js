'use strict';

// Runs the real hook script the way Claude Code does (JSON on stdin) against
// throw-away project folders, and checks the baselines it leaves for the editor.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const HOOK = path.join(__dirname, '..', 'hook', 'snapshot.js');

function setup({ git = false } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gpoc-')));
  const project = path.join(base, 'project');
  const home = path.join(base, 'home');
  fs.mkdirSync(project);
  fs.mkdirSync(home);
  if (git) execFileSync('git', ['init', '-q', project]);
  let n = 0;
  const hook = (event, tool, extra = {}) => {
    const input = { hook_event_name: event, tool_name: tool, session_id: 's1', cwd: project, ...extra };
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(input),
      env: { ...process.env, GPOC_HOME: home, CLAUDE_PROJECT_DIR: project, GPOC_DEBUG: '1' },
    });
    assert.strictEqual(r.status, 0);
  };
  return {
    project,
    home,
    write: (rel, text) => {
      fs.mkdirSync(path.dirname(path.join(project, rel)), { recursive: true });
      fs.writeFileSync(path.join(project, rel), text);
    },
    /** Runs `fn` as if it were a Bash command, with the hook events around it. */
    bash(fn, { event = 'PostToolUse' } = {}) {
      const id = 'toolu_' + ++n;
      hook('PreToolUse', 'Bash', { tool_use_id: id, tool_input: { command: 'x' } });
      fn();
      hook(event, 'Bash', { tool_use_id: id, tool_input: { command: 'x' } });
    },
    pre: (id, extra = {}) => hook('PreToolUse', 'Bash', { tool_use_id: id, tool_input: { command: 'x' }, ...extra }),
    post: (id, extra = {}) => hook('PostToolUse', 'Bash', { tool_use_id: id, tool_input: { command: 'x' }, ...extra }),
    edit(rel, text) {
      const file = path.join(project, rel);
      hook('PreToolUse', 'Edit', { tool_input: { file_path: file } });
      fs.writeFileSync(file, text);
      hook('PostToolUse', 'Edit', { tool_input: { file_path: file } });
    },
    /** rel path -> baseline record, for every applied baseline. */
    baselines() {
      const dir = path.join(home, 'baselines');
      const out = {};
      if (!fs.existsSync(dir)) return out;
      for (const name of fs.readdirSync(dir)) {
        if (!name.endsWith('.json')) continue;
        if (!fs.existsSync(path.join(dir, name.replace(/\.json$/, '.applied')))) continue;
        const rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        out[path.relative(project, rec.file)] = rec;
      }
      return out;
    },
    keep(rel) {
      const id = crypto.createHash('sha1').update(path.join(project, rel)).digest('hex');
      for (const ext of ['.json', '.applied']) fs.rmSync(path.join(home, 'baselines', id + ext), { force: true });
    },
    debugLog: () => fs.readFileSync(path.join(home, 'debug.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
  };
}

test('a command that modifies, creates and deletes files', () => {
  const t = setup();
  t.write('a.txt', 'one\ntwo\n');
  t.write('b.txt', 'keep me\n');
  t.write('sub/c.txt', 'bye\n');
  t.bash(() => {
    t.write('a.txt', 'one\nTWO\n');
    t.write('new.txt', 'hello\n');
    fs.rmSync(path.join(t.project, 'sub/c.txt'));
  });
  const b = t.baselines();
  assert.deepStrictEqual(Object.keys(b).sort(), ['a.txt', 'new.txt', path.join('sub', 'c.txt')]);
  assert.deepStrictEqual([b['a.txt'].existed, b['a.txt'].content, b['a.txt'].source], [true, 'one\ntwo\n', 'bash']);
  assert.deepStrictEqual([b['new.txt'].existed, b['new.txt'].content], [false, '']);
  assert.deepStrictEqual([b[path.join('sub', 'c.txt')].existed, b[path.join('sub', 'c.txt')].content], [true, 'bye\n']);
});

test('a command that changes nothing leaves nothing to review', () => {
  const t = setup();
  t.write('a.txt', 'one\n');
  t.bash(() => {});
  t.bash(() => {
    // rewritten with the same content: new timestamp, no change
    t.write('a.txt', 'one\n');
  });
  assert.deepStrictEqual(t.baselines(), {});
});

test('changes made between commands are not blamed on the next command', () => {
  const t = setup();
  t.write('a.txt', 'one\n');
  t.write('b.txt', 'one\n');
  t.bash(() => {});
  t.write('a.txt', 'edited by hand\n');
  t.bash(() => t.write('b.txt', 'two\n'));
  assert.deepStrictEqual(Object.keys(t.baselines()), ['b.txt']);
});

test('a failed command is captured too', () => {
  const t = setup();
  t.write('a.txt', 'one\n');
  t.bash(() => t.write('a.txt', 'two\n'), { event: 'PostToolUseFailure' });
  assert.strictEqual(t.baselines()['a.txt'].content, 'one\n');
});

test('a file under review keeps its first baseline', () => {
  const t = setup();
  t.write('a.txt', 'one\n');
  t.bash(() => t.write('a.txt', 'two\n'));
  t.bash(() => t.write('a.txt', 'three\n'));
  assert.strictEqual(t.baselines()['a.txt'].content, 'one\n');
  // after Keep, the next command is reviewed against the kept state
  t.keep('a.txt');
  t.bash(() => t.write('a.txt', 'four\n'));
  assert.strictEqual(t.baselines()['a.txt'].content, 'three\n');
});

test('an Edit followed by a command: the edit keeps its own baseline and is not reported again', () => {
  const t = setup();
  t.write('a.txt', 'one\n');
  t.write('b.txt', 'one\n');
  t.bash(() => {});
  t.edit('a.txt', 'two\n');
  assert.strictEqual(t.baselines()['a.txt'].content, 'one\n');
  assert.strictEqual(t.baselines()['a.txt'].source, undefined);
  t.keep('a.txt');
  t.bash(() => t.write('b.txt', 'two\n'));
  assert.deepStrictEqual(Object.keys(t.baselines()), ['b.txt']);
});

test('two commands running at the same time: nothing is lost', () => {
  const t = setup();
  t.write('a.txt', 'one\n');
  t.write('b.txt', 'one\n');
  t.pre('A');
  t.write('a.txt', 'two\n'); // A is running
  t.pre('B', { agent_id: 'sub1' }); // a subagent starts: it must not take A's change for the old state
  t.write('b.txt', 'two\n');
  t.post('A');
  t.post('B', { agent_id: 'sub1' });
  const b = t.baselines();
  assert.strictEqual(b['a.txt'].content, 'one\n');
  assert.strictEqual(b['b.txt'].content, 'one\n');
});

test('a command denied at the permission prompt does not make later hand edits look like Claude’s', () => {
  const t = setup();
  t.write('a.txt', 'one\n');
  t.write('b.txt', 'one\n');
  t.pre('denied'); // no "after" event ever comes
  t.write('a.txt', 'edited by hand\n');
  t.bash(() => t.write('b.txt', 'two\n'));
  assert.deepStrictEqual(Object.keys(t.baselines()), ['b.txt']);
});

test('binary files, large files and ignored folders are left out', () => {
  const t = setup();
  t.write('a.txt', 'one\n');
  t.write('data.dat', Buffer.from([1, 0, 2]));
  t.write('big.txt', 'x'.repeat(2 * 1024 * 1024 + 1));
  t.bash(() => {
    t.write('data.dat', Buffer.from([1, 0, 3]));
    t.write('big.txt', 'y'.repeat(2 * 1024 * 1024 + 1));
    t.write('image.png', 'not really a png');
    t.write('node_modules/pkg/index.js', 'x');
    t.write('a.txt', 'two\n');
  });
  assert.deepStrictEqual(Object.keys(t.baselines()), ['a.txt']);
});

test('inside a git repository, .gitignore decides what is captured', () => {
  const t = setup({ git: true });
  t.write('.gitignore', 'generated/\n*.log\n');
  t.write('src/a.js', 'one\n');
  t.write('build/kept.js', 'one\n'); // "build" is only skipped outside git
  t.bash(() => {
    t.write('src/a.js', 'two\n');
    t.write('build/kept.js', 'two\n');
    t.write('generated/x.js', 'x');
    t.write('debug.log', 'x');
    t.write('src/new.js', 'x');
  });
  assert.deepStrictEqual(Object.keys(t.baselines()).sort(), [path.join('build', 'kept.js'), path.join('src', 'a.js'), path.join('src', 'new.js')]);
});

test('a bulk change is not turned into hundreds of reviews', () => {
  const t = setup();
  t.write('a.txt', 'one\n');
  t.bash(() => {
    for (let i = 0; i < 201; i++) t.write(`gen/f${i}.txt`, 'x');
  });
  assert.deepStrictEqual(t.baselines(), {});
  const last = t.debugLog().pop();
  assert.strictEqual(last.skipped, 'bulk change');
  // the next command is reviewed normally again
  t.bash(() => t.write('a.txt', 'two\n'));
  assert.deepStrictEqual(Object.keys(t.baselines()), ['a.txt']);
});

test('the home folder is never copied', () => {
  const shadow = require('../hook/shadow');
  assert.strictEqual(shadow.projectRoot({ cwd: os.homedir() }, {}), null);
  assert.strictEqual(shadow.projectRoot({ cwd: path.parse(os.homedir()).root }, {}), null);
  assert.strictEqual(shadow.projectRoot({ cwd: path.dirname(os.homedir()) }, {}), null);
  assert.notStrictEqual(shadow.projectRoot({ cwd: os.tmpdir() }, {}), null);
});
