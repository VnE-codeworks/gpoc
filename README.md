# GPOC - Good Part Of Cursor

Cursor-style review for [Claude Code](https://claude.com/claude-code), in VS Code and in Cursor.

When Claude changes your files, GPOC shows each change inside the editor, with the removed lines in place, and lets you **Keep** or **Undo** it: per change, per file, or all at once. It runs next to the official Claude Code extension and does not modify it.

![GPOC showing Claude's changes inline, with Undo and Keep on every change](media/screenshot.png)

## Features

- **Removed lines shown inline** - the old lines sit above the new ones, with the edited part of a line marked
- **Keep / Undo per change** - buttons on every change, plus `Undo File` / `Keep File` and a diff view on a bar at the top of the file
- **Claude Changes list** - every changed file and change in the Explorer, with `Keep All` / `Undo All`
- **Edits and shell commands** - catches changes made with Claude's edit tools and changes made by Bash commands Claude runs (`sed`, generators, `rm`, ...), including created and deleted files
- **Nothing leaves your machine** - it only reads Claude Code hook events and your files; it works with a Claude subscription and needs no API key

## Install

GPOC is not on the Marketplace (see [Inline display](#inline-display) for why). Build the package and install it:

```bash
git clone https://github.com/VnE-codeworks/gpoc.git
cd gpoc
npx @vscode/vsce package
code --install-extension gpoc-*.vsix      # or: cursor --install-extension gpoc-*.vsix
```

Then, in the editor:

1. Run **GPOC: Install Claude Code Hooks** from the Command Palette and pick the project (or all projects).
2. Start a **new** Claude Code session. Sessions that were already open do not see the hooks.
3. Optional, recommended: turn on the [inline display](#inline-display).

Requirements: Claude Code, Node.js on your `PATH`, VS Code 1.85 or later (or Cursor).

## Inline display

Drawing removed lines and buttons between editor lines uses an editor feature ("editor insets") that VS Code and Cursor still mark as proposed, so it is off unless you allow it for this extension. Run **GPOC: Show Removed Lines and Buttons Inside the Editor**. It adds one line to the editor's `argv.json` (`~/.vscode/argv.json` or `~/.cursor/argv.json`):

```jsonc
"enable-proposed-api": ["VnELabs.gpoc"]
```

Quit the editor completely and open it again. Without this, GPOC still works: buttons appear as CodeLens above each change and removed lines show in a hover.

Extensions that use a proposed feature cannot be published to the Marketplace, which is why GPOC is installed from a package.

## How it works

GPOC installs [Claude Code hooks](https://code.claude.com/docs/en/hooks) into `.claude/settings.local.json` (or `~/.claude/settings.json`). The hook script lives in `~/.gpoc/`.

- **Edit tools** (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`): before the edit, the hook saves the file as a baseline.
- **Bash**: a command can touch any file, so the hook keeps a shadow copy of the project (copy-on-write clones where the file system supports them, so no extra disk space on APFS). After the command, every file that differs from the shadow gets a baseline. Inside a git repository, `.gitignore` decides what is watched.

The extension compares each baseline with the current file. **Keep** moves the baseline forward; **Undo** puts the old lines back.

## Commands

| Command | Shortcut | Description |
|---------|----------|-------------|
| GPOC: Keep Change at Cursor | `Cmd+Alt+Y` / `Ctrl+Alt+Y` | Accept the change at the cursor |
| GPOC: Undo Change at Cursor | `Cmd+Alt+N` / `Ctrl+Alt+N` | Restore the lines from before the change |
| GPOC: Next Change / Previous Change | `Alt+F6` / `Shift+Alt+F6` | Move between changes in the file |
| GPOC: Keep File / Undo File | - | Accept or undo every change in the active file |
| GPOC: Keep All Changes / Undo All Changes | - | Accept or undo every change in every file |
| GPOC: Install / Remove Claude Code Hooks | - | Add or remove the hooks |

## Limitations

- Changes made by background commands, and changes to files outside the project folder, are not caught.
- A single command that changes more than 200 files is treated as a bulk operation and is not listed.
- Binary files and files over 2 MB are left out.
- Removed lines are shown as plain text, without syntax colours.

## Development

```bash
npm test                      # unit tests, no dependencies to install
npx @vscode/vsce package      # build the .vsix
```

To try a change, start the editor with `--extensionDevelopmentPath=<this folder> --enable-proposed-api VnELabs.gpoc`.

## Disclaimer

GPOC is an independent project. It is not affiliated with, endorsed by, or sponsored by Anysphere (Cursor) or Anthropic (Claude). "Cursor" and "Claude" are trademarks of their respective owners; the name only describes what the extension is modelled on.

## License

MIT. You are free to use, change and redistribute it, as long as the copyright notice and license text stay with it. See [LICENSE](LICENSE).
