import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { activityForTool, Brain } from "../../src/state";

const bash = (command: string) => activityForTool("Bash", { command });

test("maps tools to activities", () => {
  const map = {
    Read: "reading",
    Glob: "looking",
    LS: "looking",
    ToolSearch: "looking",
    Grep: "searching",
    WebFetch: "searching",
    mcp__docs__find: "searching",
    TodoWrite: "writing",
    NotebookEdit: "coding",
    Agent: "delegating",
    Task: "delegating",
    Skill: "working",
  };
  for (const [name, activity] of Object.entries(map)) assert.equal(activityForTool(name), activity, name);
  assert.equal(activityForTool("Edit", { file_path: "notes.md" }), "writing");
  assert.equal(activityForTool("Edit", { file_path: "main.ts" }), "coding");
});

test("a build word counts as the command", () => {
  for (const c of [
    "make",
    "npm run build",
    "npm run build:web",
    "cd app && npm ci",
    "npx tsc --noEmit",
    "cargo tauri build",
    "NODE_ENV=production vite build",
    "./gradlew assemble",
    "python -m pip install x",
    "(cd a; make all)",
    "echo hi\nmake test",
    "./build.sh",
  ])
    assert.equal(bash(c), "building", c);
});

test("a build word as an argument or file name doesn't", () => {
  for (const c of [
    "cat build.log",
    "ls build/",
    "rm -rf build",
    "git log --grep=make",
    "echo make",
    "cat Makefile",
    "make.py",
    "npm run test",
    "npm info",
    "grep -r compile src",
  ])
    assert.equal(bash(c), "running", c);
});

test("long commands are matched quickly", () => {
  for (const c of ["\n", " ", ";", "a=1;", "a=1 ", "sudo ", "\nsudo ", "\n a=1", "a", "a=", "(", "npm run "]) {
    const start = performance.now();
    bash("echo " + c.repeat(100_000));
    const ms = performance.now() - start;
    assert.ok(ms < 200, `${JSON.stringify(c)}: ${ms.toFixed(0)} ms`);
  }
});

test("picking up a sleeping Clawd doesn't startle him later", () => {
  mock.timers.enable({ apis: ["Date"], now: 1e12 });
  const b = new Brain();
  b.oneShotDone("wave");
  mock.timers.tick(200_000);
  assert.equal(b.current(), "sleep");
  b.setDragging(true);
  assert.equal(b.current(), "dragged");
  b.setDragging(false);
  assert.equal(b.current(), "idle");
  mock.timers.reset();
});
