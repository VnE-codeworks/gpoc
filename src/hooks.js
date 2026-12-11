'use strict';

// Adds / removes this extension's entries in a Claude Code settings object
// (the parsed content of .claude/settings.local.json or ~/.claude/settings.json).

// The hook command runs a script under ~/.gpoc/, which is how our entries are told apart.
const MARKER = '.gpoc';
// The project was called "vnecode Review" before; its entries are taken over.
const LEGACY = 'vnecode-review';
const EDIT_TOOLS = 'Edit|Write|MultiEdit|NotebookEdit';
const TIMEOUT = 30;

// What a current install looks like. A failed Bash command still changes files,
// and Claude Code reports it through PostToolUseFailure instead of PostToolUse.
const WANTED = {
  PreToolUse: EDIT_TOOLS + '|Bash',
  PostToolUse: EDIT_TOOLS + '|Bash',
  PostToolUseFailure: 'Bash',
};
const EVENTS = Object.keys(WANTED);

function isOursCommand(command) {
  return typeof command === 'string' && (command.includes(MARKER) || command.includes(LEGACY));
}

function isOurs(group) {
  return !!group && (group.hooks || []).some((h) => isOursCommand(h.command));
}

function ourGroup(settings, ev) {
  const groups = settings && settings.hooks && settings.hooks[ev];
  return Array.isArray(groups) ? groups.find(isOurs) : undefined;
}

/** True if the hooks are there, in this version's form or an older one. */
function hasHooks(settings) {
  return !!ourGroup(settings, 'PreToolUse') && !!ourGroup(settings, 'PostToolUse');
}

/** True if the hooks are there but were written by an older version (no Bash capture, or the old name). */
function needsUpdate(settings) {
  if (!hasHooks(settings)) return false;
  return !EVENTS.every((ev) => {
    const g = ourGroup(settings, ev);
    return !!g && g.matcher === WANTED[ev] && g.hooks.every((h) => !isOursCommand(h.command) || h.command.includes(MARKER));
  });
}

/** Returns true if the object was changed. `command` must contain the marker. */
function addHooks(settings, command) {
  if (!command.includes(MARKER)) throw new Error('hook command must contain ' + MARKER);
  let changed = false;
  if (!settings.hooks || typeof settings.hooks !== 'object') settings.hooks = {};
  for (const ev of EVENTS) {
    if (!Array.isArray(settings.hooks[ev])) settings.hooks[ev] = [];
    const groups = settings.hooks[ev];
    const mine = groups.find(isOurs);
    if (!mine) {
      groups.push({ matcher: WANTED[ev], hooks: [{ type: 'command', command, timeout: TIMEOUT }] });
      changed = true;
      continue;
    }
    if (mine.matcher !== WANTED[ev]) {
      mine.matcher = WANTED[ev];
      changed = true;
    }
    for (const h of mine.hooks) {
      if (!isOursCommand(h.command)) continue;
      if (h.command !== command) {
        h.command = command;
        changed = true;
      }
      if (h.timeout !== TIMEOUT) {
        h.timeout = TIMEOUT;
        changed = true;
      }
    }
  }
  return changed;
}

/** Returns true if the object was changed. Leaves every other hook untouched. */
function removeHooks(settings) {
  let changed = false;
  if (!settings || !settings.hooks) return false;
  for (const ev of EVENTS) {
    const groups = settings.hooks[ev];
    if (!Array.isArray(groups)) continue;
    const kept = groups.filter((g) => !isOurs(g));
    if (kept.length !== groups.length) {
      changed = true;
      if (kept.length) settings.hooks[ev] = kept;
      else delete settings.hooks[ev];
    }
  }
  if (changed && Object.keys(settings.hooks).length === 0) delete settings.hooks;
  return changed;
}

/** The command our hooks currently run, if installed. */
function currentCommand(settings) {
  const mine = ourGroup(settings, 'PreToolUse');
  const h = mine && mine.hooks.find((x) => typeof x.command === 'string' && x.command.includes(MARKER));
  return h ? h.command : undefined; // an entry under the old name has no command worth keeping
}

module.exports = { MARKER, hasHooks, needsUpdate, addHooks, removeHooks, currentCommand };
