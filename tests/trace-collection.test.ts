import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, symlink, writeFile, utimes } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectCursorTrace } from "../src/traces/cursor.js";
import { collectClaudeCodeTrace, defaultProjectsDirs } from "../src/traces/claude-code.js";
import { encodeProjectPath } from "../src/traces/path-encode.js";

const START = new Date("2026-11-27T05:00:00Z");
const AFTER = "2026-11-27T05:10:00.000Z";
const AFTER_MS = Date.parse(AFTER);

let root: string;
beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), "kodwai-traces-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// Fed over stdin: Linux refuses a single argument over 128 KiB (E2BIG), and the fixtures exceed it.
function sql(db: string, statements: string) {
  execFileSync("sqlite3", [db], { input: statements });
}
const q = (v: unknown) => `'${JSON.stringify(v).replace(/'/g, "''")}'`;

describe("collectCursorTrace on a migrated Cursor install", () => {
  async function cursorFixture(workspace: string, composerId: string) {
    const base = join(root, "Cursor", "User");
    const ws = join(base, "workspaceStorage", "abc123");
    await mkdir(ws, { recursive: true });
    await mkdir(join(base, "globalStorage"), { recursive: true });
    await writeFile(join(ws, "workspace.json"), JSON.stringify({ folder: `file://${workspace}` }));
    sql(join(ws, "state.vscdb"),
      `CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
       INSERT INTO ItemTable VALUES ('composer.composerData', ${q({ hasMigratedComposerData: true, selectedComposerIds: [], lastFocusedComposerIds: [] })});`);
    const big = "x".repeat(200_000);
    sql(join(base, "globalStorage", "state.vscdb"),
      `CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
       CREATE TABLE cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);
       INSERT INTO ItemTable VALUES ('composer.composerHeaders', ${q({ allComposers: [
         { composerId, lastUpdatedAt: AFTER_MS, workspaceIdentifier: { id: "abc123" } },
         { composerId: "other-project", lastUpdatedAt: AFTER_MS, workspaceIdentifier: { id: "zzz999" } },
       ] })});
       INSERT INTO cursorDiskKV VALUES ('composerData:${composerId}', ${q({ fullConversationHeadersOnly: [{ bubbleId: "b1" }, { bubbleId: "b2" }] })});
       INSERT INTO cursorDiskKV VALUES ('bubbleId:${composerId}:b1', ${q({ type: 1, text: "Build the bookshelf API", createdAt: AFTER, context: big })});
       INSERT INTO cursorDiskKV VALUES ('bubbleId:${composerId}:b2', ${q({ type: 2, text: "Done.\nRoutes added.", createdAt: AFTER, modelInfo: { modelName: "claude-4.5-sonnet" }, context: big })});
       INSERT INTO cursorDiskKV VALUES ('bubbleId:other-project:b9', ${q({ type: 1, text: "private other project", createdAt: AFTER })});`);
    return base;
  }

  it("finds the conversation through the global composer list and reads its messages", async () => {
    const workspace = join(root, "bookshelf-rest-api");
    await mkdir(workspace);
    const base = await cursorFixture(workspace, "c0ffee-1");
    const notes: string[] = [];
    const trace = await collectCursorTrace(START, workspace, [], notes, base);
    expect(notes).toEqual([]);
    expect(trace?.turns.map((t) => [t.role, t.content])).toEqual([
      ["user", "Build the bookshelf API"],
      ["assistant", "Done.\nRoutes added."],
    ]);
    expect(trace?.model_raw).toBe("claude-4.5-sonnet");
    expect(JSON.stringify(trace)).not.toContain("private other project");
  });

  it("says why when Cursor has no workspace for the folder", async () => {
    const base = await cursorFixture(join(root, "somewhere-else"), "c0ffee-2");
    const notes: string[] = [];
    expect(await collectCursorTrace(START, join(root, "bookshelf-rest-api"), [], notes, base)).toBeNull();
    expect(notes.join(" ")).toContain("no workspace open for this folder");
  });
});

describe("collectClaudeCodeTrace", () => {
  const line = (o: object) => JSON.stringify(o) + "\n";
  const userLine = (text: string, cwd: string) => line({ type: "user", message: { content: text }, cwd, timestamp: AFTER });
  const assistantLine = (cwd: string, input: object = {}) =>
    line({ type: "assistant", cwd, timestamp: AFTER, message: { model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }, { type: "tool_use", name: "Write", input }] } });

  async function session(projects: string, folder: string, body: string) {
    const dir = join(projects, encodeProjectPath(folder));
    await mkdir(dir, { recursive: true });
    const file = join(dir, `${Math.random().toString(16).slice(2)}.jsonl`);
    await writeFile(file, body);
    await utimes(file, new Date(AFTER), new Date(AFTER));
    return file;
  }

  it("reads $CLAUDE_CONFIG_DIR/projects first", () => {
    expect(defaultProjectsDirs({ CLAUDE_CONFIG_DIR: "/x/cfg" })[0]).toBe("/x/cfg/projects");
  });

  it("finds a session recorded under the workspace's real path when it was opened through a symlink", async () => {
    const projects = join(root, "projects");
    const real = join(root, "real", "bookshelf-rest-api");
    await mkdir(real, { recursive: true });
    await symlink(join(root, "real"), join(root, "link"));
    await session(projects, real, userLine("Build it", real) + assistantLine(real));
    const trace = await collectClaudeCodeTrace(START, join(root, "link", "bookshelf-rest-api"), [], projects);
    expect(trace?.turns[0].content).toBe("Build it");
  });

  it("takes a session started in the parent folder when it worked in the workspace", async () => {
    const projects = join(root, "projects");
    const parent = join(root, "code");
    const workspace = join(parent, "bookshelf-rest-api");
    await mkdir(workspace, { recursive: true });
    await session(projects, parent, userLine("Solve the challenge in bookshelf-rest-api", parent) + assistantLine(parent, { file_path: join(workspace, "app.py") }));
    await session(projects, join(root, "secret-project"), userLine("unrelated private work", join(root, "secret-project")));
    const notes: string[] = [];
    const trace = await collectClaudeCodeTrace(START, workspace, [], projects, notes);
    expect(trace?.turns[0].content).toBe("Solve the challenge in bookshelf-rest-api");
    expect(JSON.stringify(trace)).not.toContain("unrelated private work");
  });

  it("explains when nothing matched", async () => {
    const projects = join(root, "projects");
    await session(projects, join(root, "secret-project"), userLine("unrelated", join(root, "secret-project")));
    const notes: string[] = [];
    expect(await collectClaudeCodeTrace(START, join(root, "bookshelf-rest-api"), [], projects, notes)).toBeNull();
    expect(notes[0]).toContain("worked in this folder");
  });
});
