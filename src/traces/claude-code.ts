import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import type { AgentTrace, TraceTurn } from "./types.js";
import { rateTraceQuality } from "./quality.js";
import { encodeProjectPath } from "./path-encode.js";
import { pickPrimaryModel } from "./model.js";
import { isInjectedUserText } from "./injected.js";
import type { LinkedSession } from "./linked-sessions.js";

/**
 * Collect Claude Code traces scoped to a specific workspace.
 *
 * Claude Code stores sessions under:
 *   ~/.claude/projects/<encoded-path>/<session-uuid>.jsonl
 *
 * The encoded path replaces every non-alphanumeric character with "-", e.g.:
 *   /Users/joe/my.project → -Users-joe-my-project
 *
 * Each JSONL line has: type ("user"|"assistant"|"system"), message, sessionId, cwd, timestamp
 *
 * Sessions linked to the workspace (by the kodwai plugin's hooks, or by the CLI
 * from CLAUDE_CODE_SESSION_ID) are read from their exact transcript file, which
 * also covers a session started in the folder above the workspace.
 */
export async function collectClaudeCodeTrace(
  startTime: Date,
  workspacePath: string,
  linked: LinkedSession[] = [],
  claudeProjectsDir: string | string[] = defaultProjectsDirs(),
  notes: string[] = [],
): Promise<AgentTrace | null> {
  const roots = Array.isArray(claudeProjectsDir) ? claudeProjectsDir : [claudeProjectsDir];
  // The workspace as typed and as resolved: Claude Code names its folder after the real path
  // (a workspace under /tmp is recorded as /private/tmp on macOS).
  const realWorkspace = await realpath(workspacePath).catch(() => workspacePath);
  const workspacePaths = [...new Set([workspacePath, realWorkspace])];

  // Keyed by real path: a hook may report the same file through a symlink (/tmp vs /private/tmp).
  const files = new Map<string, string>();
  const add = async (path: string) => files.set(await realpath(path).catch(() => path), path);

  for (const root of roots) {
    for (const path of await linkedTranscripts(root, linked)) await add(path);
  }
  const haveLinked = files.size > 0;
  for (const root of roots) {
    for (const wp of workspacePaths) {
      for (const path of await discoverTranscripts(root, wp, startTime, haveLinked)) await add(path);
    }
  }
  // Claude Code started in a folder above the workspace (or anywhere else) records the
  // session under that folder. Take such a session only when it worked inside the workspace.
  if (files.size === 0) {
    for (const root of roots) {
      for (const path of await sessionsTouchingWorkspace(root, workspacePaths, startTime)) await add(path);
    }
  }
  if (files.size === 0) {
    const existing = [];
    for (const root of roots) if (await isDir(root)) existing.push(root);
    notes.push(
      existing.length
        ? `no Claude Code session in ${existing.join(", ")} worked in this folder since the challenge started`
        : `Claude Code session folder not found (${roots.join(", ")})`,
    );
    return null;
  }

  const turns: TraceTurn[] = [];
  const models: (string | undefined)[] = [];
  for (const file of files.values()) {
    let content: string;
    try {
      content = await readFile(file, "utf-8");
    } catch {
      continue; // Skip unreadable files
    }
    const parsed = parseClaudeCodeTranscript(content, startTime);
    turns.push(...parsed.turns);
    models.push(...parsed.models);
  }

  if (turns.length === 0) {
    notes.push(`${files.size} Claude Code session file(s) found, none with messages since the challenge started`);
    return null;
  }
  // Several files (a linked session plus the workspace's own) interleave by time.
  if (files.size > 1) turns.sort((a, b) => (a.timestamp || "").localeCompare(b.timestamp || ""));

  const claudeModel = pickPrimaryModel(models);
  return {
    agent: "claude-code",
    turns,
    trace_quality: rateTraceQuality(turns),
    ...(claudeModel ? { model_raw: claudeModel } : {}),
  };
}

/** Where Claude Code keeps session transcripts: $CLAUDE_CONFIG_DIR/projects when set, and ~/.claude/projects. */
export function defaultProjectsDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  if (env.CLAUDE_CONFIG_DIR) dirs.push(join(env.CLAUDE_CONFIG_DIR, "projects"));
  dirs.push(join(homedir(), ".claude", "projects"));
  return [...new Set(dirs)];
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function inside(path: string, roots: string[]): boolean {
  const p = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return roots.some((r) => {
    const root = r.replace(/\\/g, "/").replace(/\/+$/, "");
    return p === root || p.startsWith(root + "/");
  });
}

/**
 * Session files modified since the start, in any project folder, whose session worked
 * in the workspace: a line whose cwd is inside it, or a tool call naming a path inside it.
 * A session that never touched the workspace is not read, so other projects stay private.
 */
export async function sessionsTouchingWorkspace(
  claudeProjectsDir: string,
  workspacePaths: string[],
  startTime: Date,
): Promise<string[]> {
  let dirs;
  try {
    dirs = (await readdir(claudeProjectsDir, { withFileTypes: true })).filter((e) => e.isDirectory());
  } catch {
    return [];
  }
  const needles = workspacePaths.map((w) => w.replace(/\/+$/, ""));
  const out: string[] = [];
  for (const dir of dirs) {
    const projectDir = join(claudeProjectsDir, dir.name);
    let entries;
    try {
      entries = await readdir(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const filePath = join(projectDir, entry.name);
      try {
        if ((await stat(filePath)).mtime < startTime) continue;
        const content = await readFile(filePath, "utf-8");
        if (!needles.some((n) => content.includes(n))) continue;
        if (touchesWorkspace(content, needles, startTime)) out.push(filePath);
      } catch {
        continue;
      }
    }
  }
  return out;
}

function touchesWorkspace(content: string, workspacePaths: string[], startTime: Date): boolean {
  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.timestamp && new Date(entry.timestamp) < startTime) continue;
    if (typeof entry.cwd === "string" && inside(entry.cwd, workspacePaths)) return true;
    const blocks = Array.isArray(entry.message?.content) ? entry.message.content : [];
    for (const b of blocks) {
      if (b?.type !== "tool_use") continue;
      const input = b.input || {};
      for (const key of ["file_path", "path", "notebook_path"]) {
        if (typeof input[key] === "string" && inside(input[key], workspacePaths)) return true;
      }
      if (typeof input.command === "string" && workspacePaths.some((w) => input.command.includes(w))) return true;
    }
  }
  return false;
}

/** Transcript files of linked sessions: the recorded path, else <projects>/<any>/<session_id>.jsonl. */
async function linkedTranscripts(claudeProjectsDir: string, linked: LinkedSession[]): Promise<string[]> {
  const out: string[] = [];
  let projectDirs: string[] | null = null;
  for (const session of linked) {
    if (session.transcript_path && (await isFile(session.transcript_path))) {
      out.push(session.transcript_path);
      continue;
    }
    if (!/^[A-Za-z0-9-]+$/.test(session.session_id)) continue;
    if (projectDirs === null) {
      try {
        projectDirs = (await readdir(claudeProjectsDir, { withFileTypes: true }))
          .filter((e) => e.isDirectory())
          .map((e) => join(claudeProjectsDir, e.name));
      } catch {
        projectDirs = [];
      }
    }
    for (const dir of projectDirs) {
      const candidate = join(dir, `${session.session_id}.jsonl`);
      if (await isFile(candidate)) {
        out.push(candidate);
        break;
      }
    }
  }
  return out;
}

/**
 * Session files in the workspace's own project folder, modified since the start.
 * The loose suffix match (workspace opened as a subfolder) only runs when no
 * session is linked, since a link is exact.
 */
async function discoverTranscripts(
  claudeProjectsDir: string,
  workspacePath: string,
  startTime: Date,
  haveLinked: boolean,
): Promise<string[]> {
  const encodedPath = encodeProjectPath(workspacePath);

  let allDirs: string[];
  try {
    allDirs = (await readdir(claudeProjectsDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return []; // No ~/.claude/projects/ directory
  }

  let projectDirs = allDirs.filter((name) => name === encodedPath);
  if (projectDirs.length === 0 && !haveLinked) {
    // Try partial match — the workspace may be a subdirectory
    const suffix = encodedPath.split("-").slice(-3).join("-");
    projectDirs = allDirs.filter((name) => name.endsWith(suffix));
  }

  const out: string[] = [];
  for (const name of projectDirs) {
    const projectDir = join(claudeProjectsDir, name);
    let entries;
    try {
      entries = await readdir(projectDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const filePath = join(projectDir, entry.name);
      try {
        const s = await stat(filePath);
        if (s.mtime < startTime) continue; // Skip old sessions
      } catch {
        continue;
      }
      out.push(filePath);
    }
  }
  return out;
}

/**
 * Turns from one Claude Code transcript, from `startTime` on. Lines Claude Code
 * injected itself (`isMeta`: skill bodies, command caveats) and other
 * harness-injected text are not the user's words, so they're skipped.
 */
export function parseClaudeCodeTranscript(content: string, startTime: Date): { turns: TraceTurn[]; models: string[] } {
  const turns: TraceTurn[] = [];
  const models: string[] = [];

  for (const line of content.split("\n")) {
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // Skip unparseable lines
    }

    // Filter by timestamp — only include messages after startTime
    if (entry.timestamp) {
      const msgTime = new Date(entry.timestamp);
      if (msgTime < startTime) continue;
    }

    if (entry.type === "user") {
      if (entry.isMeta) continue;
      const msg = entry.message;
      if (!msg?.content) continue;
      // Content can be string or array of content blocks
      const text = extractText(msg.content);
      if (text && !isInjectedUserText(text)) {
        turns.push({ role: "user", content: text.slice(0, 2000), timestamp: entry.timestamp });
      }
    } else if (entry.type === "assistant") {
      const msg = entry.message;
      if (msg?.model) models.push(msg.model);
      if (!msg?.content) continue;
      const text = extractText(msg.content);
      const toolCalls = extractToolCalls(msg.content);
      if (text || toolCalls) {
        turns.push({
          role: "assistant",
          content: (text || "[tool use only]").slice(0, 2000),
          timestamp: entry.timestamp,
          tool_calls: toolCalls,
        });
      }
    }
  }

  return { turns, models };
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Extract text from Anthropic API message content (string or content blocks array).
 */
function extractText(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";

  return content
    .filter((block: any) => block.type === "text")
    .map((block: any) => block.text || "")
    .join("\n")
    .trim();
}

/**
 * Extract tool calls from content blocks.
 */
function extractToolCalls(content: any): { name: string; input: string; output: string }[] | undefined {
  if (!Array.isArray(content)) return undefined;

  const calls = content
    .filter((block: any) => block.type === "tool_use")
    .map((block: any) => ({
      name: block.name || "unknown",
      input: (typeof block.input === "string" ? block.input : JSON.stringify(block.input || "")).slice(0, 500),
      output: "", // Output comes in subsequent tool_result messages
    }));

  return calls.length > 0 ? calls : undefined;
}
