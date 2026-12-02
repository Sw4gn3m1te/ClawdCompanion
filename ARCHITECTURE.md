# Clawd Companion — Architecture

Clippy-style desktop companion: animated pixel-art Clawd with its own chat bubble, backed by a
hidden headless Claude Code process (uses the user's Claude Code login, no API key).

Stack: Tauri 2 (Rust) + Vite + vanilla TS. Windows-first.

```
Tauri window (transparent, frameless, always-on-top, no taskbar)
  src/ (TS)
    main.ts       wiring: Claude events -> Brain + Chat; drag/click; hit regions; dev keys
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
    lib.rs        commands, tray, window placement, click-through poll thread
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
state.ts/main.ts. New parts/props go in clawd-base.ts as char grids using palette.ts chars.

## Window behavior
- Click-through: frontend sends hit rects (canvas + open bubble) via `set_hit_regions`; Rust polls
  cursor every 40ms and toggles `set_ignore_cursor_events` (ignored windows get no mouse events,
  so the webview can't do this itself).
- Click Clawd = toggle bubble; drag >4px = `startDragging`; position saved on move end.
- Tray: show/hide (left click), open chat, new chat, Permissions/Workspace/Model/Effort
  submenus, open workspace / config folder / config.json (tauri-plugin-opener), quit.
- Chat toolbar (under the input): mode chip cycles `PERMISSION_MODES`; workspace chip opens a
  folder picker (tauri-plugin-dialog, `pick_workspace`).
- Right-click Clawd: webview menu suppressed; Rust pops a native menu (`show_context_menu`);
  popup-menu clicks arrive in `Builder::on_menu_event`, tray clicks in the tray's handler.

## Settings (model / effort / permission mode / workspace)
- Stored in config.json, passed as `--model` / `--effort` / `--permission-mode` / cwd on spawn.
- Changed via tray, toolbar chips, or `/model`, `/effort`, `/workspace` in chat (handled in main.ts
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

## Global shortcut
- `toggle_shortcut` in config (default `ctrl+shift+c`), registered at startup with
  tauri-plugin-global-shortcut; toggles window visibility like the tray click.
