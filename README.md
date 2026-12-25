# Clawd Companion: a desktop pet and chat GUI for Claude Code

Clawd Companion is an animated pixel-art desktop pet for Windows, backed by
[Claude Code](https://claude.com/claude-code). Clawd sits in the corner of your screen, chats with
you in a small bubble, works on your projects, and acts out what Claude is doing while it reads,
codes and runs commands. Think Clippy, with Claude Code behind him. Built with Tauri 2, Rust and
TypeScript.

<p>
  <img src="docs/states/thinking.png" width="96" alt="Pixel-art Clawd thinking while Claude works on a reply">
  <img src="docs/states/reading.png" width="96" alt="Pixel-art Clawd reading a book while Claude reads a file">
  <img src="docs/states/coding.png" width="96" alt="Pixel-art Clawd at a computer while Claude edits code">
  <img src="docs/states/asking.png" width="96" alt="Pixel-art Clawd raising a claw to ask for permission">
  <img src="docs/states/happy.png" width="96" alt="Pixel-art Clawd celebrating a finished reply">
</p>

**[Download the latest Windows installer](https://github.com/Sw4gn3m1te/ClawdCompanion/releases/latest)**
· [Features](#features) · [Animations](#states) · [Config](#config) · [FAQ](#faq) ·
[Build from source](#build-from-source)

Unofficial project, not affiliated with or endorsed by Anthropic.

## Quick start

1. Install Claude Code and log in. `claude -p "hi"` should work in a terminal.
2. Download the `x64-setup.exe` from the
   [latest release](https://github.com/Sw4gn3m1te/ClawdCompanion/releases/latest) and run it. It
   installs for the current user only, so no admin rights are needed.
3. Start Clawd from the Start menu, click him and ask something. To work on a project, pick its
   folder from the 📁 chip under the chat input.

To have him start with Windows, tick **Start with Windows** in the tray menu. It's never turned on
automatically.

## Features

### Chat with Claude Code from your desktop

- **Chat bubble.** Click Clawd and ask anything. Replies stream in live, with Markdown, tables and
  clickable links.
- **No API key.** Chat runs on a hidden, headless [Claude Code](https://claude.com/claude-code)
  process and uses your existing Claude Code login.
- **Quiet output.** Tool calls and Claude's narration fold into one line per reply, like
  "▸ 1 file read · 2 edits". Click it to see the details.
- **Attachments.** Drop files or images onto Clawd or the chat, or paste a screenshot with
  **Ctrl+V**.
- **Copy.** **⧉** copies a code block or a whole reply.
- **Stop, clear, resume.** **■** stops a reply, and your next message picks the chat back up. **⟲**
  or `/clear` starts a new chat. `/resume` lists the workspace's saved chats to continue.
- **Remote Control.** `/remote-control` (or `/rc`) continues the chat in a terminal with Claude
  Code's Remote Control on, so you can use it from claude.ai/code or the Claude app. Close that
  terminal before chatting with Clawd again; `/resume` brings back the latest.
- **Help.** `/help` lists all commands and keys.

### Work on your projects

- **Workspaces.** Pick a project folder from the 📁 chip under the input, the tray or with
  `/workspace <path>`. Switching starts a new chat there.
- **Permission modes, as in VS Code.** Click the mode chip under the input to cycle between
  ✋ **Ask before edits**, ⏵⏵ **Edit automatically**, ⚡ **Auto** (approves safe actions itself
  and only asks about risky ones) and ⏸ **Plan mode**.
- **Clawd asks before acting.** Actions that need approval show a card with **Allow** and **Deny**.
  When Claude Code suggests a rule, **Allow for this chat** is there too and shows exactly what it
  allows. Clawd asks again after a stop, or once the model or permissions change. Questions and
  finished plans get their own cards.
- **Model and effort.** The chat header shows both, like "Opus 5.6 · medium". Click it to change
  them, or use the tray, `/model opus 5.5` or `/effort high`. The chat is kept.
- **Agents.** When Claude starts subagents, a chip in the bottom row counts them. Click it to switch
  between the main chat and each agent's prompt, live transcript and result, or to stop them all.
- **Tools, skills and plugins.** Switch any of them off for Clawd only, in the [config](#config).

### Keep an eye on usage

- **Token counter.** The header estimates the size of the chat itself, like "~80 tok". Hover for the
  totals Claude Code processed, including its own instructions and agents, and the cost. After
  `/resume`, those totals may lack earlier usage.
- **Session and weekly limits.** Two bars show how much of your Claude subscription's 5-hour and
  7-day limits is used. Hover to see when they reset. They update along with replies.

### A desktop pet that stays out of your way

- **Reacts to what Claude does.** Reading, searching, coding, building, running commands, directing
  agents: each has its own animation. See [States](#states).
- **Never steals the keyboard.** Clawd and the chat float on top without a taskbar entry, and
  pop-ups such as permission cards leave the focus where it is.
- **Chat over fullscreen games.** Many fullscreen games minimize when they lose focus. Over one,
  Clawd captures your typing instead while the game keeps running (the input gets an orange frame).
  **Enter** sends, **Esc** goes back to the game. Change when this happens under **Settings > Keep
  app in focus** in the tray.
- **Drag him anywhere.** Drag Clawd or the chat header; he stays on the screen and remembers his
  place. Shake him and he gets dizzy.
- **Hide him** with a right-click; click the tray icon to bring him back. Starting Clawd again shows
  the one already running.

### Make it yours

**⚙** in the chat header has text size, theme, Clawd size, opacity, model and effort in one place.

- **Light and dark theme** for the chat, also with `/theme light` and `/theme dark`.
- **Text size** from 10 to 22 px, also with **Ctrl +**, **Ctrl -** and **Ctrl 0**.
- **Clawd size** from tiny to large, always drawn in crisp pixels.
- **Opacity** from 100% down to 40%.
- **Resizable chat.** Drag the corner grip (the one away from Clawd); the size is remembered.

### Shortcuts

| Keys | Where | What |
|---|---|---|
| **Ctrl+Shift+C** | Anywhere | Shows or hides Clawd and his chat |
| **Ctrl+Shift+T** | Anywhere | Shows the chat, then focuses it, then hides it |
| **Enter** / **Shift+Enter** | Chat | Sends / starts a new line |
| **↑** / **↓** | Chat | Earlier messages |
| **Ctrl +** / **Ctrl -** / **Ctrl 0** | Chat | Text size |
| **Esc** | Chat | Closes the open menu or agent, otherwise hides the chat |

The first two can be changed in the [config](#config).

### Tray menu

| Entry | What's in it |
|---|---|
| **Show / hide Clawd**, **Open chat**, **New chat** | |
| **Claude** | Model, effort, permissions |
| **Workspace** | Choose a folder, go back to Clawd's own folder, open the folder |
| **Appearance** | Theme, Clawd size, opacity |
| **Settings** | Keep app in focus, Start with Windows (off by default), open the config or its folder |
| **Quit** | |

## States

Clawd has an animation for each thing Claude Code can be doing.

| State | Preview | When |
|---|:-:|---|
| idle | <img src="docs/states/idle.png" width="72" alt="Pixel-art Clawd, idle state"> | Nothing going on. Breathes, blinks, glances around |
| sleep | <img src="docs/states/sleep.png" width="72" alt="Pixel-art Clawd, sleep state"> | Idle for 3 minutes |
| wave | <img src="docs/states/wave.png" width="72" alt="Pixel-art Clawd, wave state"> | App start, bubble opened, new chat |
| listening | <img src="docs/states/listening.png" width="72" alt="Pixel-art Clawd, listening state"> | You're typing a message |
| thinking | <img src="docs/states/thinking.png" width="72" alt="Pixel-art Clawd, thinking state"> | Waiting for Claude, between tool calls |
| talking | <img src="docs/states/talking.png" width="72" alt="Pixel-art Clawd, talking state"> | Reply text is streaming in |
| reading | <img src="docs/states/reading.png" width="72" alt="Pixel-art Clawd, reading state"> | `Read` (open book) |
| searching | <img src="docs/states/searching.png" width="72" alt="Pixel-art Clawd, searching state"> | `Grep`, `WebSearch`, `WebFetch`, MCP tools |
| looking | <img src="docs/states/looking.png" width="72" alt="Pixel-art Clawd, looking state"> | `Glob`, `LS`, `ToolSearch` (looks left and right) |
| writing | <img src="docs/states/writing.png" width="72" alt="Pixel-art Clawd, writing state"> | Editing prose files (`.md`, `.txt`, …), `TodoWrite` |
| coding | <img src="docs/states/coding.png" width="72" alt="Pixel-art Clawd, coding state"> | Editing any other file, `NotebookEdit` |
| building | <img src="docs/states/building.png" width="72" alt="Pixel-art Clawd, building state"> | Shell command that builds or installs (`npm run build`, `cargo build`, `pip install`, …) |
| running | <img src="docs/states/running.png" width="72" alt="Pixel-art Clawd, running state"> | Any other `Bash` or `PowerShell` command |
| working | <img src="docs/states/working.png" width="72" alt="Pixel-art Clawd, working state"> | Any other tool |
| delegating | <img src="docs/states/delegating.png" width="72" alt="Pixel-art Clawd, delegating state"> | Starting agents, or waiting while they gather information |
| constructing | <img src="docs/states/constructing.png" width="72" alt="Pixel-art Clawd, constructing state"> | Waiting while an agent edits files or runs commands |
| happy | <img src="docs/states/happy.png" width="72" alt="Pixel-art Clawd, happy state"> | Reply finished |
| surprised | <img src="docs/states/surprised.png" width="72" alt="Pixel-art Clawd, surprised state"> | A search found something, he's woken from sleep, or an answer arrives after a long think |
| error | <img src="docs/states/error.png" width="72" alt="Pixel-art Clawd, error state"> | The reply failed or Claude Code stopped |
| asking | <img src="docs/states/asking.png" width="72" alt="Pixel-art Clawd, asking state"> | Waiting for you to approve something or answer a question |
| dragged | <img src="docs/states/dragged.png" width="72" alt="Pixel-art Clawd, dragged state"> | You're dragging him around |
| dizzy | <img src="docs/states/dizzy.png" width="72" alt="Pixel-art Clawd, dizzy state"> | You shook him while dragging |

All art is char-grid pixel art in `src/sprites/`, rendered at runtime without image files. The first
sprite set (thinner arms, darker orange) is kept in `src/sprites/v1/`, with previews
in `docs/states-v1/`.

## Config

`%APPDATA%\com.clawd.companion\config.json` is created on first run:

| Key | Default | Purpose |
|---|---|---|
| `allowed_tools` | `Read Glob Grep NotebookRead WebSearch TodoWrite Task Agent` | Tools that never ask. Edit, Write, Bash and WebFetch are left out on purpose, so the permission mode decides |
| `permission_mode` | `default` | `default` (ask before edits), `acceptEdits`, `auto` or `plan` |
| `toggle_shortcut` | `ctrl+shift+c` | Global show/hide shortcut, read at startup. Empty disables it |
| `chat_shortcut` | `ctrl+shift+t` | Global chat shortcut (show → focus → hide), read at startup. Empty disables it |
| `keyboard_capture` | `fullscreen` | When focusing the chat captures your typing instead of taking the focus: `fullscreen` (over fullscreen apps such as games), `always` or `never`. Also in the tray (**Keep app in focus**) |
| `model` | `opus` | Model alias (`fable`, `opus`, `sonnet`, `haiku`) or full model name |
| `effort` | `medium` | `low`, `medium`, `high`, `xhigh` or `max` |
| `workspace` | `%APPDATA%\com.clawd.companion\workspace` | Claude Code's working directory |
| `system_prompt` | Clawd persona | Appended to Claude Code's system prompt |
| `claude_path` | auto-detect | Path to the `claude` executable |
| `chat_size` | `null` | Chat bubble size `[w, h]`, set by dragging its corner grip. `null` sizes it to its content |
| `clawd_position` | `null` | Where Clawd was left, in screen pixels |
| `opacity` | `1.0` | Window opacity |
| `clawd_size` | `normal` | `tiny`, `small`, `normal`, `big` or `large` |
| `font_size` | `13` | Chat text size in pixels, 10 to 22 |
| `theme` | `light` | Chat colours: `light` or `dark` |
| `recent_workspaces` | `[]` | Last five custom workspaces, shown in the 📁 chip |
| `tools`, `skills`, `plugins` | `{}` | What Claude Code offers, as `"name": true` or `false`. See below |

If you edit the file and make a mistake, Clawd tells you, ignores the wrong value
(or the whole file, if it can't be read) and keeps the previous settings.

`tools`, `skills` and `plugins` fill themselves in with your first message. Set an entry to `false`
to switch it off for Clawd only; your own Claude Code settings stay untouched. `true` doesn't let a
tool run without asking, that's what `allowed_tools` is for. A single skill of a plugin set to
`false` is blocked, but Claude still sees it in its list; to remove it completely, switch off the
plugin.

## FAQ

**Do I need an Anthropic API key?** No. Clawd uses the Claude Code installation and login you
already have, so chats count towards the same usage as Claude Code itself.

**Does it run on macOS or Linux?** Only Windows is supported. The installer is Windows x64, and
focus, fullscreen and keyboard handling use Windows APIs.

**Windows warns me about the installer. Why?** The installer isn't code-signed, so SmartScreen may
show a warning. You can also [build it from source](#build-from-source).

**Can Claude change my files without asking?** By default, edits and shell commands that need
approval show an **Allow** / **Deny** card first. The permission mode under the chat input
controls this, and `allowed_tools` in the [config](#config) lists the tools that never ask.

**Clawd can't find Claude Code. What now?** Set `claude_path` in the [config](#config) to your
`claude` executable.

## Build from source

Requirements: Node.js, Rust (MSVC toolchain), and Claude Code installed and logged in.

```sh
npm install
npm run tauri dev     # run in dev mode (keys 1-0, q-p, a-d preview each state, Esc resets)
npm run tauri build   # build the installer
```

`npm run tauri build` writes the installer to
`src-tauri/target/release/bundle/nsis/Clawd Companion_<version>_x64-setup.exe`.

## Development

- `npm run states` regenerates the previews in `docs/states/` after you change a sprite.
- `npm run icon` regenerates the app icons from the sprite.
- `npm test` tests the animation states and drag handling.
- `cargo test` (run in `src-tauri/`) tests the Rust side, such as the Claude Code stream parser.
- See [ARCHITECTURE.md](ARCHITECTURE.md) for how the pieces fit together.

## License

[MIT](LICENSE) for the code. It doesn't cover Anthropic's names or trademarks, or the Clawd character.
