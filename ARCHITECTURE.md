# Clawd Companion — Architecture

Clippy-style desktop companion: animated pixel-art Clawd with its own chat bubble, backed by a
hidden headless Claude Code process (uses the user's Claude Code login, no API key).

Stack: Tauri 2 (Rust) + Vite + vanilla TS. Windows-first.

```
Two Tauri windows (transparent, frameless, always-on-top, no taskbar):
  "main" (index.html, 64-192px) = Clawd;  "chat" (chat.html) = the bubble, placed next to him
  src/ (TS)
    main.ts       Clawd window: Renderer + Brain, click (toggle chat) / drag, drop, dev keys;
                  applies "brain" commands sent by the chat window
    chat-main.ts  chat window: Claude events -> Chat + brain commands; local /commands; cards
    state.ts      Brain: picks animation. Priority dizzy > dragged > one-shot > sleep >
                  activity
    renderer.ts   one timer per frame (none while hidden), 32px grid scaled by whole numbers
    drag.ts       when a drag ends (button released); shake.ts: shaking -> dizzy
    markdown.ts   Markdown -> HTML (escapes first); guard.ts: short click lock for what just appeared
    chat.ts       bubble DOM, streaming, busy/stop button, token counter, paste
    prompt.ts     cards: permissions, questions, plans
    appearance.ts theme + text size: Ctrl +/-/0, optimistic save
    settings-menu.ts  header's gear menu (text size, theme, Clawd size, opacity, model,
                  effort, version) + model label (+ .css)
    menu.ts       the toolbar's upward menus (folder, agents), one open at a time
    icons.ts      inline SVG icons on one 24-unit grid
    usage.ts      session/weekly limit bars (+ usage.css)
    agents.ts     agents chip, menu and transcript view (+ agents.css)
    events.ts     typed ClawdEvent (mirror of Rust enum) + invoke wrappers
    sprites/
      palette.ts     char -> color, SIZE=32
      clawd-base.ts  Pose -> Raster; body parts + PROPS as char grids
      animations.ts  ANIMS: name -> { frames: Pose[], fps, loop }
      scenes.ts      the two long agent scenes (delegating, constructing)
        ^ Tauri events "clawd", "tray" / invoke
  src-tauri/src/
    claude.rs     Bridge: owns `claude -p --input-format stream-json --output-format stream-json
                  --verbose --include-partial-messages`, parses lines -> ClawdEvent
    config.rs     %APPDATA%/com.clawd.companion/config.json (allowed_tools, permission_mode,
                  model, workspace, system_prompt, claude_path, position,
                  sizes, theme, tools/skills/plugins, ...)
    attachments.rs  pasted images -> temp files
    models.rs     models with versions, asked from the CLI, cached in models.json
    tokens.rs     size estimate for chat content whose token count isn't reported
    placement.rs  both windows: show/hide/focus (Win32), chat layout next to Clawd, snapping
    capture.rs    typing into the chat over fullscreen games without focusing it (keyboard hook)
    lib.rs        commands, tray, shortcuts
```

## Claude bridge
- One persistent process per session; user msgs written to stdin as stream-json lines.
- Event mapping: `system/init` -> ready (session_id stored); `content_block_start` tool_use ->
  tool_start; assistant msg tool_use input -> tool_detail (command/file_path, refines the
  activity); thinking block -> thinking; `text_delta` (top-level only) -> text_delta;
  user `tool_result` -> tool_end{is_error, found}; `result` -> done; `rate_limit_event` -> limits;
  process exit -> error. `map_line` does the stateless part, `Inner::observe` the rest (busy,
  agents, usage totals).
- `init` is sent at the start of every turn, also of turns that start by themselves (see Agents),
  so it sets `busy`; `result` clears it.
- `generation` counter invalidates reader threads of killed processes.
- Cancel = kill; next send respawns with `--resume <session_id>`. New chat = kill + forget id.
- cwd = workspace dir. `allowed_tools` never ask (read/search/TodoWrite/Task/Agent). Edit,
  Write, Bash and WebFetch are deliberately not in it: the `--permission-mode` decides whether
  they ask (auto-allowing both file reads and URL fetches would let a prompt-injected page
  exfiltrate files unseen). Each rule is passed as its own argument (rules can contain spaces).
- Spawned directly, never via `cmd /C`. Kill = `taskkill /T /F` on the whole tree, so Stop
  also ends running tool processes. Unknown control_request subtypes get an error reply.
- config.json: all read-modify-write goes through `config::update` (one lock, atomic
  write-then-rename). A file that can't be read or parsed is never overwritten: the previous
  settings stay in use (`config.last-good.json`), reported via `Settings.notices`. A bad field only
  resets itself; in tools/skills/plugins anything but a clear `true` counts as off. Changing a
  setting meanwhile first copies the faulty file to a new `.bak`.
- CSP in tauri.conf.json limits the page to its own files and Tauri IPC.

## Tokens & limits
- `done.usage` is the conversation's total: the chat replaces its numbers, never adds.
- The header shows `chat_tokens` ("~80 tok"): the main agent's output (exact) plus an estimate
  (4 bytes per token) of the user's messages, attachments and tool results. The reported input
  can't be used: it's mostly Claude Code's own setup (~27k with the first message, ~2k more when
  connectors finish loading) and depends on what was cached. After `/resume` it's counted from
  the transcript (sessions.rs).
- The tooltip adds what was processed: uncached input + cache writes, output, cache reads (the same
  context read again at every step) and cost, subagents included.
- `total_cost_usd` and `modelUsage` are running totals, but saved on a clean exit only: after a
  kill `--resume` restores an older one. So `Totals` adds up `model_usage_since_last_result`, and
  takes the restored total as the start when it's higher (`/resume` of an old session). For a turn
  killed before its `result`, the main agent's tokens come from the stream events, except the
  output of the message that was cut off (only reported at its end); its cost is unknown.
- Limits: `rate_limit_info.unifiedWindows.{five_hour,seven_day}` {utilization 0-1, resetsAt unix s}.
  Only sent along with replies and not for API keys, so usage.ts keeps the last values in
  localStorage, marks them as last known and drops a window once its reset time has passed.

## Agents
- Subagents run in the background by default: the turn's `result` arrives while they work, and when
  one finishes, Claude Code starts another turn by itself (`Chat.autoTurn`).
- `task_started` (only `task_type: local_agent`) -> agent_started; lines with a
  `parent_tool_use_id` -> agent_text / agent_tool, never the main log; `task_notification` ->
  agent_done, exactly once per run. `task_updated` can end an agent without a notification, so its
  status is held until the next `background_tasks_changed` or `result`. Process end -> "stopped".
- An agent continued via SendMessage starts under a new tool_use_id while its lines keep the first
  one as parent; `agent_calls` maps it back.
- The chat ignores events unless `live` (from a sent message until the process is killed), as a
  straggler would otherwise look like a self-started turn.
- Stop during a turn kills the process and all agents. Between turns the button is Send, so the
  agents menu offers "Stop all agents" then. Same path (`cancel`): the next message resumes the
  session.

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
- Security of the cards: every input field is shown, long ones visibly cut with "Show all"; fields
  that switch off a protection become a warning line; the description is marked as Claude's words;
  hidden/bidi characters are spelled out; new cards ignore clicks for 500ms (guard.ts).
- `Bridge::respond` filters answers whatever the frontend sends: only rules offered with that
  request, always `destination:"session"`; `allowedPrompts` of a plan is dropped (approving a plan
  would grant commands the card never showed).
- "Allow for this chat" rules live in the claude process only, so a restart (Stop, settings) asks
  again. Passing them on as `--allowedTools` would turn text Claude wrote into CLI rules.
- Links in replies have no href: `open_url` takes http/https only. If a label looks like another
  address than its target, the real host is shown after it.
- While any card is open Clawd plays `asking`. Cards of background agents stay open past `done`.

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
| searching | Grep, WebSearch, WebFetch, mcp__* (peering through loupe) |
| looking | Glob, LS, ToolSearch (looks left and right) |
| writing | Edit/Write on prose files (.md, .txt…), TodoWrite (pencil + notepad) |
| coding | Edit/Write on other files, NotebookEdit (laptop) |
| building | Bash/PowerShell running a build/install command (hammer) |
| running | other Bash/PowerShell |
| working | any other tool (spanner and gear) |
| delegating | subagents run and only gather (delivery desk) |
| constructing | a running subagent has used Edit/Write/Bash/... (building site) |
| happy | turn done ok (one-shot) |
| surprised | search found results / woken from sleep / answer after >8s thinking (one-shot, yellow !) |
| error | turn/process error (one-shot) |
| asking | permission / question card waiting for the user ("?" bubble, claw raised) |
| dragged | window being dragged |
| dizzy, dizzyDragged | shaken hard: 4 reversals of 40px+ within 0.9s; wears off after 1.5s |

delegating <-> constructing finishes its scene first (scenes.ts); everything else switches at once.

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
- Drag end (500ms without moves and, asked via `pointer_held`, the button released: the OS drag loop
  swallows mouseup) -> `clawd_settled` clamps Clawd into the work area and saves
  `clawd_position`. Dragging the chat header moves Clawd via `chat_drag` start/move/end.
- `clawd_size` (tiny..large = 2x..6x of the 32px grid): the window is always 32 * N physical px, so
  the sprite is never rescaled. Sizes are placed relative to where the user put him.
- `tauri-plugin-single-instance`: a second start shows the running Clawd. Matches by identifier, so
  quit an installed Clawd before testing a build.
- Animations: the Brain lives in Clawd's window; the chat sends `BrainCmd`s (`emitTo("main",
  "brain")`, serialized so they arrive in order). `set` can be conditional (`only`/`unless`).
- Chat size: `null` chat_size = auto, the page reports the bubble's natural height
  (`resize_chat(.., save=false)`); grip drags save it. The min height is the content-free height
  (everything but the log, plus an empty log), i.e. the size it starts at. If larger text or the
  agent view needs more than the saved height, the window grows without saving (`fitHeight`).
- The auto size's maximum (`.bubble` max-height) includes the limits row, whose height is repeated in
  style.css: change them together. An auto-sized bubble also grows to fit the open settings menu.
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
  editing keys, Ctrl+V (clipboard read on a worker thread), Ctrl+A and Ctrl +/-/0 (by virtual key,
  the same on every layout) go as "capture_key" events.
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
- Tray: show/hide, open chat (focused), new chat, submenus Claude (model, effort,
  permissions), Workspace, Appearance (theme, size, opacity) and Settings (keep app in focus,
  autostart, config file/folder), quit.

## Remote Control
- `/remote-control` isn't available in `-p` mode, and `--remote-control` is ignored there. So
  `Bridge::remote_control` kills Clawd's process and runs `cmd /C start ... claude --resume <id>
  --remote-control Clawd` (same tools/mode/model/effort) in a new console. Refused while a turn
  or agents run. cmd.exe expands %VAR% even in quotes, so arguments are escaped for it.

## Settings (model / effort / permission mode / workspace)
- Stored in config.json, passed as `--model` / `--effort` / `--permission-mode` / cwd on spawn.
- Changed via tray, gear menu, toolbar chips, or `/model`, `/effort`, `/workspace` in chat (handled in chat-main.ts
  `localCommand`, never sent to Claude) -> `set_*` commands -> `update_settings`: save, restart,
  re-check tray items, emit `settings` (chat diffs it against the previous one and announces it).
- `restart_when_idle` kills the process, or defers while a turn or agents run (then 2s more, as a
  self-started turn may follow); the next message respawns with `--resume`, so the conversation
  survives. Until then messages use the old settings.
- Workspace changes use `reset_when_idle` instead: sessions belong to a folder, so the session
  id is dropped and the next message starts a new conversation in the new folder. A message sent
  between turns applies it at once, even if that ends agents in the old folder.

## Tools, skills, plugins
- Config maps name -> true/false, filled from `init` (first message). They only restrict:
  `--disallowedTools`, and per session `--settings` {skillOverrides, enabledPlugins}; the user's own
  Claude Code settings aren't touched. New names are added as true, `false` is kept.
- `skillOverrides` doesn't reach skills that come with a plugin: those are blocked by a `Skill(..)`
  rule but stay listed; switching off the plugin removes them.

## Models
- models.rs sends an `initialize` control request to a short-lived CLI process at startup (no
  message, no tokens; without MCP servers, hooks or a saved session). The answer lists every model
  with version and supported efforts. Cached in models.json; a changed list refills the tray menu
  and emits `settings`. Without a CLI: the plain aliases.
- `overflow` models go under "More models". An unsupported effort is accepted silently by the CLI,
  so the next lower supported one is passed instead; the configured value stays saved.

## Theme & text size
- `theme` (light|dark) and `font_size` (10-22, default 13) only restyle the chat: saved through
  `update_ui_settings`, no Claude Code restart.
- style.css: colours are vars on `:root`, overridden by `:root[data-theme="dark"]`; sizes are rem
  on `--fs`. New UI uses only these. `color-scheme` is on `.bubble`, not `:root`: a dark root would
  paint the transparent window.
- appearance.ts shows a change at once and saves it 200ms later; `settings` events are ignored for
  it until then, as they still carry the old value.
- Ctrl +/-/0 is handled in the chat page (and via capture_key), not as a global shortcut, which
  would take zoom away from other apps.

## Dev
- `npm run tauri dev`; in dev, keys 1-0,q-p,a-d force each animation, Esc releases.
- `npm run icon` regenerates app icons from the sprite.
- `npm run states` renders every animation to `docs/states/<name>.png` (APNG) for the README;
  rerun after sprite changes. Shared PNG/APNG encoder: `scripts/png.ts`.
- `npm test` (scripts/tests): drag end, tool -> animation. `cargo test` (in src-tauri): stream-json
  mapping, agent tracking, usage totals, permission filter, config recovery, window placement.
  `cargo test -- --ignored` also asks the real CLI for its models.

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
