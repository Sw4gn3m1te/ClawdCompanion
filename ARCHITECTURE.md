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
- Headless can't prompt for permissions: only `allowed_tools` (default read/search/web) run;
  widen via config.json (`permission_mode: "acceptEdits"` etc.). cwd = workspace dir.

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
- Tray: show/hide (left click), open chat, new chat, Model/Effort check submenus, open
  workspace / config folder / config.json (tauri-plugin-opener), quit.
- Right-click Clawd: webview menu suppressed; Rust pops a native menu (`show_context_menu`);
  popup-menu clicks arrive in `Builder::on_menu_event`, tray clicks in the tray's handler.

## Settings (model / effort)
- Stored in config.json (`model`, `effort`), passed as `--model` / `--effort` on spawn.
- Changed via tray or `/model`, `/effort` in chat (handled in main.ts `localCommand`, never sent
  to Claude) -> `set_model` / `set_effort` -> `update_settings`: save, `restart_when_idle`,
  re-check tray items, emit `settings` (chat announces it).
- `restart_when_idle` kills the process (or defers until the current turn's `result` if busy);
  the next message respawns with `--resume`, so the conversation survives.

## Dev
- `npm run tauri dev`; in dev, keys 1-0,q-u force each animation, Esc releases.
- `npm run icon` regenerates app icons from the sprite.
- `npm run states` renders every animation to `docs/states/<name>.png` (APNG) for the README;
  rerun after sprite changes. Shared PNG/APNG encoder: `scripts/png.ts`.
- `cargo test` (in src-tauri) covers stream-json mapping.
