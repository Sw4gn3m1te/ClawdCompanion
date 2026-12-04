# Clawd Companion — Architecture

Clippy-style desktop companion: animated pixel-art Clawd with its own chat bubble, backed by a
hidden headless Claude Code process (uses the user's Claude Code login, no API key).

Stack: Tauri 2 (Rust) + Vite + vanilla TS. Windows-first.

```
Two Tauri windows (transparent, frameless, always-on-top, no taskbar):
  "main" (index.html, 128x128) = Clawd;  "chat" (chat.html) = the bubble, placed next to him
  src/ (TS)
    main.ts       Clawd window: Renderer + Brain, click (toggle chat) / drag, drop, dev keys;
                  applies "brain" commands sent by the chat window
    chat-main.ts  chat window: Claude events -> Chat + brain commands; local /commands; cards
    state.ts      Brain: picks animation. Priority dragged > one-shot > sleep > activity
    renderer.ts   rAF loop, frame timing, per-frame raster cache, 32px grid scaled x4
    chat.ts       bubble DOM, markdown-lite, busy/stop button
    events.ts     typed ClawdEvent (mirror of Rust enum) + invoke wrappers
    sprites/
      palette.ts     char -> color, SIZE=32
      clawd-base.ts  Pose -> Raster; body parts + PROPS as char grids
      animations.ts  ANIMS: name -> { frames: Pose[], fps, loop }
        ^ Tauri events "clawd", "tray" / invoke
  src-tauri/src/
    claude.rs     Bridge: owns `claude -p --input-format stream-json --output-format stream-json
                  --verbose --include-partial-messages`, parses lines -> ClawdEvent
    config.rs     %APPDATA%/com.clawd.companion/config.json (allowed_tools, permission_mode,
                  model, workspace, system_prompt, claude_path, position)
    placement.rs  both windows: show/hide/focus (Win32), chat layout next to Clawd, snapping
    capture.rs    typing into the chat over fullscreen games without focusing it (keyboard hook)
    lib.rs        commands, tray, shortcuts
```

## Claude bridge
- One persistent process per session; user msgs written to stdin as stream-json lines.
- Event mapping: `system/init` -> ready (session_id stored); `content_block_start` tool_use ->
  tool_start; assistant msg tool_use input -> tool_detail (command/file_path, refines the
  activity); thinking block -> thinking; `text_delta` (top-level only) -> text_delta;
  user `tool_result` -> tool_end{is_error, found}; `result` -> done; process exit -> error.
- `generation` counter invalidates reader threads of killed processes.
- Cancel = kill; next send respawns with `--resume <session_id>`. New chat = kill + forget id.
- cwd = workspace dir. `allowed_tools` never ask (read/search/TodoWrite/Task/Agent). Edit,
  Write, Bash and WebFetch are deliberately not in it: the `--permission-mode` decides whether
  they ask (auto-allowing both file reads and URL fetches would let a prompt-injected page
  exfiltrate files unseen). Each rule is passed as its own argument (rules can contain spaces).
- Spawned directly, never via `cmd /C`. Kill = `taskkill /T /F` on the whole tree, so Stop
  also ends running tool processes. Unknown control_request subtypes get an error reply.
- config.json: all read-modify-write goes through `config::update` (one lock, atomic
  write-then-rename). An unparsable file is moved to `config.json.bak` and reported via
  `Settings.notices`, never silently overwritten.
- CSP in tauri.conf.json limits the page to its own files and Tauri IPC.

## Permissions & questions
- Spawned with `--permission-prompt-tool stdio`. When a tool needs approval, Claude Code writes
  `{"type":"control_request","request_id","request":{"subtype":"can_use_tool","tool_name","input",..}}`
  and blocks until it reads a reply on stdin:
  `{"type":"control_response","response":{"subtype":"success","request_id","response":R}}` with
  R = `{"behavior":"allow","updatedInput":{..}}` or `{"behavior":"deny","message":".."}`.
- `control_request` -> `PermissionRequest` event -> prompt.ts renders a card -> `respond_permission`
  -> `Bridge::respond`. `control_cancel_request` -> `PermissionCancelled` (card closes).
- AskUserQuestion arrives the same way; answers go back as `updatedInput.answers`
  (`{question text: "label, label"}`). ExitPlanMode shows the plan; approving can add
  `updatedPermissions: [{type:"setMode",mode,destination:"session"}]`, and the frontend also
  saves that mode to config so the next restart matches.
- While any card is open Clawd plays `asking`.

## Animations
| State | Trigger |
|---|---|
| idle | default (breathe, blink, glance) |
| sleep | idle 3 min |
| wave | start, bubble opened, new chat (one-shot) |
| listening | typing in input |
| thinking | sent / thinking block / tool finished / text paused 700ms |
| talking | text deltas streaming |
| reading | Read (open book) |
| searching | Grep, Glob, WebSearch, WebFetch, mcp__* (peering through loupe) |
| writing | Edit/Write on prose files (.md, .txt…), TodoWrite (pencil + notepad) |
| coding | Edit/Write on other files, NotebookEdit (laptop) |
| building | Bash/PowerShell running a build/install command (hammer) |
| running | other Bash/PowerShell |
| working | any other tool |
| happy | turn done ok (one-shot) |
| surprised | search found results / woken from sleep / answer after >8s thinking (one-shot, yellow !) |
| error | turn/process error (one-shot) |
| asking | permission / question card waiting for the user ("?" bubble, claw raised) |
| dragged | window being dragged |

Sprite style follows `example.png`: 16x12 flat body, 2x2 eyes, 4x4 arms, 2x4 legs (2px chunks).
The previous, thinner-armed sprite set is archived in `src/sprites/v1/` (previews in
`docs/states-v1/`); it isn't imported anywhere. To switch back, point the imports in
`renderer.ts`, `main.ts`, `state.ts` and the scripts at `sprites/v1/`.

Adding an animation: add name to `AnimName` + entry in `ANIMS` (animations.ts), map trigger in
state.ts/chat-main.ts. New parts/props go in clawd-base.ts as char grids using palette.ts chars.

## Window behavior
- Two windows. Clawd's is just the sprite; the chat window is the bubble plus a 12px transparent
  margin (`PAD` in placement.rs = `--pad` in style.css) for its tail and shadow. No click-through
  polling is needed any more.
- `placement::layout` puts the chat above Clawd (right-aligned), else below, left, right: the
  first side that fits his monitor's work area; it runs on every Clawd `Moved` event, so the chat
  follows drags. It emits `chat_layout` {side, grip, tail}: the bubble draws its tail towards
  Clawd and its resize grip in the far corner.
- Drag end (500ms without moves, `clawd_settled`) clamps Clawd into the work area and saves
  `clawd_position`. Dragging the chat header moves Clawd via `chat_drag` start/move/end.
- Animations: the Brain lives in Clawd's window; the chat sends `BrainCmd`s (`emitTo("main",
  "brain")`, serialized so they arrive in order). `set` can be conditional (`only`/`unless`).
- Chat size: `null` chat_size = auto, the page reports the bubble's natural height
  (`resize_chat(.., save=false)`); grip drags save it. The min height is the content-free height
  (everything but the log, plus an empty log), i.e. the size it starts at.
- The log follows new output only while scrolled to the bottom (24px slack); otherwise a ↓
  button shows. Sending a message jumps back down.

## Focus (games)
- Windows are shown with `ShowWindow(SW_SHOWNOACTIVATE)`, so popping up (permission card, error,
  chat shortcut) never takes the keyboard from the foreground app. Visibility/foreground checks use
  `IsWindowVisible` / `GetForegroundWindow`; hides also go through Tauri so its visible flag stays
  in sync for the `show()` + `set_focus()` used to actually focus the chat.
- Focusing remembers the foreground window (unless it's ours); hiding the focused chat gives it
  back (`SetForegroundWindow`). Exclusive-fullscreen games still minimize while the chat has the
  keyboard (Windows does that to any focus change); borderless ones don't.
- Capture mode (capture.rs): when the chat would be focused while the foreground window is
  fullscreen (`SHQueryUserNotificationState` says D3D fullscreen/busy, or a captionless window
  covers its monitor; `keyboard_capture` = fullscreen|always|never), a `WH_KEYBOARD_LL` hook on
  its own thread swallows keys instead and the game keeps the focus. Text comes from
  `ToUnicodeEx` in the game's layout with the hook's own modifier state (AltGr, dead keys);
  editing keys, Ctrl+V (clipboard read on a worker thread) and Ctrl+A go as "capture_key" events.
  The chat edits its hidden textarea and shows a mirror with caret/selection (`.input-mirror`).
  Ends on Enter (after sending), Esc, chat/toggle shortcut (matched by the hook itself), hiding
  the chat, or the target losing the foreground. Keys held at start and their key-ups pass through
  (no stuck keys); so do Win combos, F-keys, media keys. The chat gets `WS_EX_NOACTIVATE` while
  capturing (set directly; Tauri's `set_focusable` would re-show/activate the window).
- On top of fullscreen games: GLFW games (Minecraft) make their window topmost and re-raise it on
  every focus gain, and `SW_SHOWNOACTIVATE` doesn't raise. So showing raises too
  (`SetWindowPos(HWND_TOPMOST, SWP_NOACTIVATE)`), shortcuts treat a window covered by the
  foreground one as not shown (`is_seen`), and `keep_on_top` re-raises after foreground changes:
  a `SetWinEventHook(EVENT_SYSTEM_FOREGROUND)` thread checks every 100ms for 2s and re-raises (max
  3 times) if a fullscreen foreground window covers Clawd/chat. There's no event for top-level
  z-order changes (EVENT_OBJECT_REORDER doesn't fire for them; tested), hence the short check.
- `chat_shortcut` (default ctrl+shift+t): hidden -> show unfocused (Clawd too) ; shown, not
  focused -> focus ; focused -> hide. Hiding Clawd hides the chat and reopens it with him.
- Click Clawd = toggle chat (focused). Right-click Clawd: native menu (`show_context_menu`).
- Tray: show/hide, open chat (focused), new chat, Permissions/Workspace/Model/Effort/Opacity
  submenus, open folders/config, autostart, quit.

## Remote Control
- `/remote-control` isn't available in `-p` mode, and `--remote-control` is ignored there. So
  `Bridge::remote_control` kills Clawd's process and runs `cmd /C start ... claude --resume <id>
  --remote-control Clawd` (same tools/mode/model/effort) in a new console. Refused while busy.

## Settings (model / effort / permission mode / workspace)
- Stored in config.json, passed as `--model` / `--effort` / `--permission-mode` / cwd on spawn.
- Changed via tray, toolbar chips, or `/model`, `/effort`, `/workspace` in chat (handled in chat-main.ts
  `localCommand`, never sent to Claude) -> `set_*` commands -> `update_settings`: save, restart,
  re-check tray items, emit `settings` (chat diffs it against the previous one and announces it).
- `restart_when_idle` kills the process (or defers until the current turn's `result` if busy);
  the next message respawns with `--resume`, so the conversation survives.
- Workspace changes use `reset_when_idle` instead: sessions belong to a folder, so the session
  id is dropped and the next message starts a new conversation in the new folder.

## Dev
- `npm run tauri dev`; in dev, keys 1-0,q-i force each animation, Esc releases.
- `npm run icon` regenerates app icons from the sprite.
- `npm run states` renders every animation to `docs/states/<name>.png` (APNG) for the README;
  rerun after sprite changes. Shared PNG/APNG encoder: `scripts/png.ts`.
- `cargo test` (in src-tauri) covers stream-json mapping.

## Reduced output
- chat.ts folds each turn's tool calls into one `.msg.summary` line ("1 file read · 2 edits").
  Narration streamed before a tool call is moved into that line's collapsible details
  (`.interim`); only text after the last tool call (the answer) stays visible.

## Sessions (/resume)
- sessions.rs reads `~/.claude/projects/<cwd with non-alphanumerics as '-'>/<id>.jsonl`
  (`CLAUDE_CONFIG_DIR` respected). `list_sessions` gives title (first real user message) and
  mtime; `resume_session` sets the Bridge's session id (next message spawns with `--resume`)
  and returns user messages plus Claude's final reply per turn for the bubble.

## Global shortcuts
- `toggle_shortcut` (default `ctrl+shift+c`, Clawd + chat) and `chat_shortcut` (default
  `ctrl+shift+t`, see Focus) in config, registered at startup with tauri-plugin-global-shortcut.
