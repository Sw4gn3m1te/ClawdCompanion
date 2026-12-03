# Clawd Companion

A Clippy-style desktop buddy: an animated pixel-art **Clawd** that lives in the corner of your screen,
chats with you, and acts out what Claude is doing.

<img src="docs/states/idle.png" width="96" alt="Clawd idle">

## Features

- **Chat bubble.** Click Clawd and ask anything. Replies stream in live.
- **Quiet output.** Tool calls and Claude's narration between them fold into one line per reply,
  like "▸ 1 file read · 2 edits". Only the final answer stays visible. Click the line to see the
  details.
- **No API key.** Chat runs on a hidden, headless [Claude Code](https://claude.com/claude-code)
  process and uses your existing Claude Code login.
- **Reacts to what Claude does.** Every tool call has its own animation: reading, searching, coding,
  writing, building, running commands. See [States](#states).
- **Stays out of your way.** The window is transparent, always on top and has no taskbar entry.
  Clicks pass through everywhere except Clawd and the bubble.
- **Drag to move.** Drag Clawd or the chat header. Clawd remembers where you put him.
- **Resizable chat.** Drag the chat's top-left corner to make it bigger; the size is remembered.
- **Code you can copy.** Every code snippet and code block in a reply has a ⧉ copy button.
- **Attach files.** Drop files or images onto Clawd or the chat. Images are sent inline, other
  files by path. Remove one with its ×.
- **Token counter.** The chat header shows the tokens used in this conversation; hover for the
  input/output split and cost.
- **Prompt history.** Press ↑ / ↓ in the input to bring back earlier messages.
- **Opacity.** Pick 100 %–40 % in the tray's **Opacity** menu.
- **Session control.** **■** stops the current reply, and the next message picks the conversation
  back up. **⟲** starts a fresh chat. `/resume` lists the workspace's saved conversations; pick
  one, or type `/resume <number>`, to restore it and keep going.
- **Show/hide shortcut.** **Ctrl+Shift+C** shows or hides Clawd from anywhere. You can change it with
  `toggle_shortcut` in the config.
- **Model and effort.** Pick them in the tray's **Model** and **Effort** submenus, or type
  `/model [name]` and `/effort [level]` in the chat. With no argument, the command shows the
  current value and the options. A change takes effect on the next message and keeps the
  conversation, and a running reply finishes first.
- **Works on your projects.** Pick a workspace folder, or one of the last five you used, from the
  📁 chip under the chat input, from
  the tray's **Workspace** menu, or with `/workspace <path>` (`/workspace default` goes back to
  Clawd's own folder). Switching the workspace starts a new conversation there.
- **Permission modes, as in VS Code.** Click the mode chip under the input to cycle between
  ✋ **Ask before edits**, ⏵⏵ **Edit automatically**, ⚡ **Auto** (approves safe actions itself
  and only asks about risky ones) and ⏸ **Plan mode**. You can also pick one from the tray's
  **Permissions** menu.
- **Clawd asks before acting.** Edits and shell commands that need approval show an **Allow** /
  **Deny** card in the bubble. Questions from Claude show answer buttons and a free-text field,
  and a finished plan shows **Approve** / **Keep planning**. Clawd raises his claw under a "?"
  while he waits for you.
- **Tray icon.** Show or hide Clawd, open the chat, start a new chat, switch the permission mode,
  workspace, model or effort, open the Clawd (workspace) folder, the config folder or
  `config.json`, turn **Start with Windows** on or off (off by default), or quit.
- **Right-click Clawd** to hide him. Click the tray icon to bring him back.
- **Sprites in code.** All art is char-grid pixel art in `src/sprites/`, rendered at runtime. No
  image assets.

## States

| State | Preview | When |
|---|:-:|---|
| idle | <img src="docs/states/idle.png" width="72"> | Nothing going on. Breathes, blinks, glances around |
| sleep | <img src="docs/states/sleep.png" width="72"> | Idle for 3 minutes |
| wave | <img src="docs/states/wave.png" width="72"> | App start, bubble opened, new chat |
| listening | <img src="docs/states/listening.png" width="72"> | You're typing a message |
| thinking | <img src="docs/states/thinking.png" width="72"> | Waiting for Claude, between tool calls |
| talking | <img src="docs/states/talking.png" width="72"> | Reply text is streaming in |
| reading | <img src="docs/states/reading.png" width="72"> | `Read` (open book) |
| searching | <img src="docs/states/searching.png" width="72"> | `Grep`, `Glob`, `WebSearch`, `WebFetch`, MCP tools |
| writing | <img src="docs/states/writing.png" width="72"> | Editing prose files (`.md`, `.txt`, …), `TodoWrite` |
| coding | <img src="docs/states/coding.png" width="72"> | Editing any other file, `NotebookEdit` |
| building | <img src="docs/states/building.png" width="72"> | Shell command that builds or installs (`npm run build`, `cargo build`, `pip install`, …) |
| running | <img src="docs/states/running.png" width="72"> | Any other `Bash` or `PowerShell` command |
| working | <img src="docs/states/working.png" width="72"> | Any other tool (subagents, …) |
| happy | <img src="docs/states/happy.png" width="72"> | Reply finished |
| surprised | <img src="docs/states/surprised.png" width="72"> | A search found something, he's woken from sleep, or an answer arrives after a long think |
| error | <img src="docs/states/error.png" width="72"> | The reply failed or Claude Code stopped |
| asking | <img src="docs/states/asking.png" width="72"> | Waiting for you to approve something or answer a question |
| dragged | <img src="docs/states/dragged.png" width="72"> | You're dragging him around |

The first sprite set (thinner arms, darker orange) is kept in `src/sprites/v1/`, with previews in
`docs/states-v1/`.

## Getting started

Requirements: Node.js, Rust (MSVC toolchain on Windows), and Claude Code installed and logged in
(`claude -p "hi"` should work).

```sh
npm install
npm run tauri dev     # run in dev mode (keys 1-0, q-i preview each state, Esc resets)
npm run tauri build   # build the installer
```

`npm run tauri build` writes the installer to
`src-tauri/target/release/bundle/nsis/Clawd Companion_<version>_x64-setup.exe`. It installs for
the current user only, so no admin rights are needed. After installing, start Clawd from the
Start menu. To have him start with Windows, tick **Start with Windows** in the tray menu. It's
never turned on automatically.

## Config

`%APPDATA%\com.clawd.companion\config.json` is created on first run:

| Key | Default | Purpose |
|---|---|---|
| `allowed_tools` | `Read Glob Grep NotebookRead WebSearch TodoWrite Task Agent` | Tools that never ask. Edit, Write, Bash and WebFetch are left out on purpose, so the permission mode decides |
| `permission_mode` | `default` | `default` (ask before edits), `acceptEdits`, `auto` or `plan` |
| `toggle_shortcut` | `ctrl+shift+c` | Global show/hide shortcut, read at startup. Empty disables it |
| `model` | `opus` | Model alias (`fable`, `opus`, `sonnet`, `haiku`) or full model name |
| `effort` | `medium` | `low`, `medium`, `high`, `xhigh` or `max` |
| `workspace` | `%APPDATA%\com.clawd.companion\workspace` | Claude Code's working directory |
| `system_prompt` | Clawd persona | Appended to Claude Code's system prompt |
| `claude_path` | auto-detect | Path to the `claude` executable |
| `chat_size` | `null` | Chat bubble size `[w, h]`, set by dragging its top-left corner |
| `opacity` | `1.0` | Window opacity, set from the tray |
| `recent_workspaces` | `[]` | Last five custom workspaces, shown in the 📁 chip |

## Development

- `npm run states` regenerates the previews in `docs/states/` after you change a sprite.
- `npm run icon` regenerates the app icons from the sprite.
- `cargo test` (run in `src-tauri/`) tests the Claude Code stream parser.
- See [ARCHITECTURE.md](ARCHITECTURE.md) for how the pieces fit together.
