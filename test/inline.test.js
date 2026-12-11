'use strict';

const test = require('node:test');
const assert = require('node:assert');
const core = require('../src/core');
const html = require('../src/insetHtml');
const argv = require('../src/argv');

test('innerChange finds the edited part of a line', () => {
  assert.deepStrictEqual(core.innerChange('const TAX_RATE = 0.18;', 'const TAX_RATE = 0.20;'), { prefix: 19, suffix: 1 });
  assert.deepStrictEqual(core.innerChange('  return a;', '  return a + b;'), { prefix: 10, suffix: 1 });
  // nothing in common but the indent: marking a part would not help
  assert.strictEqual(core.innerChange('  foo();', '  let x = 1'), null);
  assert.strictEqual(core.innerChange('', 'abc'), null);
});

test('innerChanges pairs lines only when both sides have the same number of lines', () => {
  const base = ['a = 1;', 'keep', 'b = 2;'];
  const cur = ['a = 5;', 'keep', 'b = 2;', 'c = 3;'];
  const hunks = core.diffLines(base, cur);
  assert.deepStrictEqual(hunks.map((h) => core.innerChanges(base, cur, h).length), [1, 0]);
  assert.deepStrictEqual(core.innerChanges(base, cur, hunks[0])[0], { baseLine: 0, curLine: 0, prefix: 4, suffix: 1 });
});

test('removed-lines block: escapes code, marks the changed part, caps very long blocks', () => {
  const one = html.hunkBlock({ removed: [{ text: 'if (a < b && c > "d") {', from: 4, to: 9 }], nonce: 'n', layout: { longest: 80, reserve: 120 } });
  assert.strictEqual(one.rows, 1);
  assert.ok(one.html.includes('if (<span class="w">a &lt; b</span> &amp;&amp; c &gt; &quot;d&quot;) {'));
  assert.ok(!one.html.includes('a < b'));
  assert.ok(one.html.includes('data-longest="80"') && one.html.includes('data-reserve="120"'));
  assert.ok(one.html.includes('data-act="keep"') && one.html.includes('data-act="undo"'));

  const added = html.hunkBlock({ removed: [], nonce: 'n' });
  assert.strictEqual(added.rows, 1); // a row for the buttons even when nothing was removed

  const many = html.hunkBlock({ removed: Array.from({ length: 55 }, (_, i) => ({ text: 'line ' + i })), nonce: 'n' });
  assert.strictEqual(many.rows, html.MAX_REMOVED_ROWS + 1);
  assert.ok(many.html.includes('15 more removed lines'));
});

test('file bar shows the counts and every file action', () => {
  const bar = html.fileBar({ changes: 1, added: 3, removed: 2, viaBash: true, nonce: 'n' });
  assert.strictEqual(bar.rows, 1);
  assert.ok(bar.html.includes('1 change via Bash'));
  for (const act of ['prev', 'next', 'diff', 'undoFile', 'keepFile']) assert.ok(bar.html.includes(`data-act="${act}"`));
});

test('argv.json: the switch is added without touching comments or other settings', () => {
  const before = `// Comment with a { brace and "quotes".
{
\t// "disable-hardware-acceleration": true,
\t"enable-crash-reporter": true, // trailing comment
\t"crash-reporter-id": "8f570214"
}
`;
  const id = 'VnELabs.gpoc';
  assert.strictEqual(argv.isEnabled(before, id), false);
  const after = argv.enable(before, id);
  assert.ok(after.includes('// Comment with a { brace and "quotes".\n{\n\t// Added by'));
  assert.ok(after.includes('"enable-proposed-api": ["VnELabs.gpoc"],'));
  assert.ok(after.endsWith(before.slice(before.indexOf('\t// "disable'))));
  assert.strictEqual(argv.isEnabled(after, id), true);
  assert.strictEqual(argv.enable(after, id), after); // already there: unchanged

  assert.strictEqual(argv.isEnabled(argv.enable('', id), id), true);
  assert.strictEqual(argv.isEnabled(argv.enable('{}', id), id), true);
  // a file that does not parse, or a value that is not a list: refuse rather than guess
  assert.strictEqual(argv.enable('{ broken', id), null);
  assert.strictEqual(argv.enable('{ "enable-proposed-api": true }', id), null);
});

test('argv.json: joins a list that is already there and takes over the entry under the old name', () => {
  const id = 'VnELabs.gpoc';
  const other = argv.enable('{\n\t// keep me\n\t"enable-proposed-api": ["other.ext"],\n\t"x": 1\n}\n', id);
  assert.strictEqual(other, '{\n\t// keep me\n\t"enable-proposed-api": ["other.ext", "VnELabs.gpoc"],\n\t"x": 1\n}\n');

  const renamed = argv.enable('{\n\t"enable-proposed-api": ["vnecode.vnecode-review", "other.ext"],\n\t"x": 1\n}\n', id);
  assert.strictEqual(renamed, '{\n\t"enable-proposed-api": ["other.ext", "VnELabs.gpoc"],\n\t"x": 1\n}\n');

  // the editor compares ids without case
  assert.strictEqual(argv.isEnabled('{ "enable-proposed-api": ["vnelabs.gpoc"] }', id), true);
  // a commented-out entry is not an entry
  assert.strictEqual(argv.isEnabled('{\n\t// "enable-proposed-api": ["VnELabs.gpoc"]\n}', id), false);
});
