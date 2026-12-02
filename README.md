# Clawd Companion

A Clippy-style desktop buddy: an animated pixel-art **Clawd** that lives in the corner of your screen,
chats with you, and acts out what Claude is doing.

<img src="docs/states/idle.png" width="96" alt="Clawd idle">

## Features

- **Chat bubble.** Click Clawd and ask anything. Replies stream in live.
- **No API key.** Chat runs on a hidden, headless [Claude Code](https://claude.com/claude-code)
  process and uses your existing Claude Code login.
- **Reacts to what Claude does.** Every tool call has its own animation: reading, searching, coding,
  writing, building, running commands. See [States](#states).
- **Stays out of your way.** The window is transparent, always on top and has no taskbar entry.
  Clicks pass through everywhere except Clawd and the bubble.
- **Drag to move.** Clawd remembers where you put him.
- **Session control.** **■** stops the current reply, and the next message picks the conversation
  back up. **⟲** starts a fresh chat.
- **Model and effort.** Pick them in the tray's **Model** and **Effort** submenus, or type
  `/model [name]` and `/effort [level]` in the chat. With no argument, the command shows the
  current value and the options. A change takes effect on the next message and keeps the
  conversation, and a running reply finishes first.
- **Tray icon.** Show or hide Clawd, open the chat, start a new chat, switch the model or effort,
  open the Clawd (workspace) folder, the config folder or `config.json`, or quit.
- **Right-click Clawd** to hide him. Click the tray icon to bring him back.
- **Safe by default.** Claude Code can only read and search files and fetch web pages. You can
  allow more in the config.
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
| dragged | <img src="docs/states/dragged.png" width="72"> | You're dragging him around |

The first sprite set (thinner arms, darker orange) is kept in `src/sprites/v1/`, with previews in
`docs/states-v1/`.

## Getting started

Requirements: Node.js, Rust (MSVC toolchain on Windows), and Claude Code installed and logged in
(`claude -p "hi"` should work).

```sh
npm install
npm run tauri dev     # run in dev mode (keys 1-0, q-u preview each state, Esc resets)
npm run tauri build   # build the installer
```

## Config

`%APPDATA%\com.clawd.companion\config.json` is created on first run:

| Key | Default | Purpose |
|---|---|---|
| `allowed_tools` | `Read Glob Grep WebSearch WebFetch` | Tools Claude may use without asking |
| `permission_mode` | none | For example `acceptEdits`, to let Clawd edit files |
| `model` | Claude Code default | Model alias (`fable`, `opus`, `sonnet`, `haiku`) or full model name |
| `effort` | Claude Code default | `low`, `medium`, `high`, `xhigh` or `max` |
| `workspace` | `%APPDATA%\com.clawd.companion\workspace` | Claude Code's working directory |
| `system_prompt` | Clawd persona | Appended to Claude Code's system prompt |
| `claude_path` | auto-detect | Path to the `claude` executable |

## Development

- `npm run states` regenerates the previews in `docs/states/` after you change a sprite.
- `npm run icon` regenerates the app icons from the sprite.
- `cargo test` (run in `src-tauri/`) tests the Claude Code stream parser.
- See [ARCHITECTURE.md](ARCHITECTURE.md) for how the pieces fit together.
