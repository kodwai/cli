import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { homedir, platform } from "node:os";
import type { AgentTrace, TraceTurn } from "./types.js";
import { rateTraceQuality } from "./quality.js";
import { pickPrimaryModel } from "./model.js";
import { isInjectedUserText } from "./injected.js";
import { cleanToolInput } from "./private.js";
import type { LinkedSession } from "./linked-sessions.js";
import { sqliteFailure, sqliteJsonRows } from "./sqlite.js";

/**
 * Collect Cursor traces for a specific workspace.
 *
 * Cursor stores data in two SQLite databases:
 *
 * 1. Per-workspace: <Cursor>/User/workspaceStorage/<hash>/state.vscdb
 *    - workspace.json maps <hash> to the project folder
 *    - ItemTable `composer.composerData` lists the workspace's conversations (older
 *      versions), or only the selected/last focused ones once `hasMigratedComposerData`
 *      is set
 * 2. Global: <Cursor>/User/globalStorage/state.vscdb
 *    - ItemTable `composer.*` (for example `composer.composerHeaders`): after the
 *      migration, every conversation with its workspaceIdentifier and lastUpdatedAt
 *    - cursorDiskKV `composerData:<id>` (message order) and `bubbleId:<id>:<bubble>` (messages)
 *
 * The global database is often several GB, so queries use key ranges (which use the
 * primary key index; LIKE does not) and extract only the fields a turn needs.
 * Every failure is recorded in `notes` so the CLI can say why no trace was found.
 */
export async function collectCursorTrace(
  startTime: Date,
  workspacePath: string,
  linked: LinkedSession[] = [],
  notes: string[] = [],
  cursorBase: string = defaultCursorBase(),
): Promise<AgentTrace | null> {
  try {
    await stat(cursorBase);
  } catch {
    notes.push(`Cursor data folder not found (${cursorBase})`);
    return null;
  }

  const globalDb = join(cursorBase, "globalStorage", "state.vscdb");
  const workspaces = await matchWorkspaces(cursorBase, workspacePath, true);
  // The user may have opened the parent folder; never a sibling of the workspace.
  if (workspaces.length === 0) workspaces.push(...(await matchWorkspaces(cursorBase, join(workspacePath, ".."), false)));

  const composerIds: string[] = [];
  const add = (id: string) => {
    if (/^[A-Za-z0-9-]+$/.test(id) && !composerIds.includes(id)) composerIds.push(id);
  };
  for (const ws of workspaces) for (const id of workspaceComposerIds(ws.dbPath, notes)) add(id);
  for (const id of globalComposerIds(globalDb, workspaces, startTime, notes)) add(id);
  for (const session of linked) add(session.session_id);

  if (workspaces.length === 0 && linked.length === 0) notes.push("Cursor has no workspace open for this folder");
  else if (composerIds.length === 0) notes.push("no Cursor conversation found for this folder");

  let { turns, models } = composerIds.length
    ? extractBubbles(globalDb, composerIds, startTime, notes)
    : { turns: [] as TraceTurn[], models: [] as string[] };

  // Nothing in the database, but the plugin recorded agent transcript files.
  if (turns.length === 0) {
    for (const session of linked) {
      if (!session.transcript_path) continue;
      try {
        const parsed = parseCursorTranscript(await readFile(session.transcript_path, "utf-8"), startTime);
        turns = turns.concat(parsed.turns);
        models = models.concat(parsed.models);
      } catch {
        // missing or unreadable transcript
      }
    }
  }

  if (turns.length === 0) {
    if (composerIds.length) notes.push(`${composerIds.length} Cursor conversation(s) found, none with messages since the challenge started`);
    return null;
  }

  const cursorModel = pickPrimaryModel(models);
  return {
    agent: "cursor",
    turns,
    trace_quality: rateTraceQuality(turns),
    ...(cursorModel ? { model_raw: cursorModel } : {}),
  };
}

function defaultCursorBase(): string {
  const p = platform();
  if (p === "darwin") return join(homedir(), "Library", "Application Support", "Cursor", "User");
  if (p === "linux") return join(homedir(), ".config", "Cursor", "User");
  const appdata = process.env.APPDATA || join(homedir(), "AppData", "Roaming");
  return join(appdata, "Cursor", "User");
}

interface MatchedWorkspace {
  hash: string;
  folder: string;
  dbPath: string;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

/** Workspace storage folders whose project folder is the target or a parent of it (or inside it, when allowed). */
async function matchWorkspaces(cursorBase: string, targetPath: string, allowInside: boolean): Promise<MatchedWorkspace[]> {
  const wsStorage = join(cursorBase, "workspaceStorage");
  const out: MatchedWorkspace[] = [];
  const target = normalizePath(targetPath);
  let dirs;
  try {
    dirs = await readdir(wsStorage, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    try {
      const wsJson = JSON.parse(await readFile(join(wsStorage, dir.name, "workspace.json"), "utf-8"));
      // file:///C:/... on Windows leaves "/C:/..." after the scheme; separators are normalised on both sides.
      const folder = normalizePath(decodeURIComponent(wsJson.folder || "").replace("file://", ""));
      if (!folder) continue;
      const within = (a: string, b: string) => a === b || a.startsWith(b + "/");
      if (within(target, folder) || (allowInside && within(folder, target))) {
        out.push({ hash: dir.name, folder, dbPath: join(wsStorage, dir.name, "state.vscdb") });
      }
    } catch {
      continue;
    }
  }
  return out;
}

/** Composer ids listed in a workspace's own state.vscdb. */
function workspaceComposerIds(dbPath: string, notes: string[]): string[] {
  try {
    const rows = sqliteJsonRows(dbPath, "SELECT json_object('v', value) FROM ItemTable WHERE key = 'composer.composerData'");
    return rows.flatMap((r) => parseComposerIds(String(r.v ?? "")));
  } catch (err) {
    notes.push(`Cursor workspace database: ${sqliteFailure(err)}`);
    return [];
  }
}

/**
 * Composer ids from the global `composer.*` ItemTable entries (current Cursor), kept
 * when the conversation belongs to a matched workspace and was updated since the start.
 */
function globalComposerIds(globalDb: string, workspaces: MatchedWorkspace[], startTime: Date, notes: string[]): string[] {
  if (workspaces.length === 0) return [];
  let rows: any[];
  try {
    rows = sqliteJsonRows(globalDb, "SELECT json_object('v', value) FROM ItemTable WHERE key >= 'composer.' AND key < 'composer/'");
  } catch (err) {
    notes.push(`Cursor global database: ${sqliteFailure(err)}`);
    return [];
  }
  const hashes = new Set(workspaces.map((w) => w.hash));
  const folders = workspaces.map((w) => w.folder);
  const out: string[] = [];
  for (const r of rows) {
    let data: any;
    try {
      data = JSON.parse(String(r.v ?? ""));
    } catch {
      continue;
    }
    for (const c of data?.allComposers || []) {
      if (!c?.composerId) continue;
      const wid = c.workspaceIdentifier || {};
      const uriPath = normalizePath(decodeURIComponent(String(wid.uri?.fsPath || wid.uri?.path || wid.uri?.external || "").replace("file://", "")));
      const mine = hashes.has(wid.id) || (uriPath && folders.some((f) => f === uriPath));
      if (!mine) continue;
      const updated = Number(c.lastUpdatedAt || c.createdAt || 0);
      if (updated && updated < startTime.getTime()) continue;
      out.push(c.composerId);
    }
  }
  return out;
}

/**
 * Extract composer IDs from a workspace's `composer.composerData` JSON value.
 *
 * Cursor has used two schemas here:
 *  - Legacy: a full `allComposers` array of `{ composerId }` objects.
 *  - Current: newer versions drop `allComposers` and keep only lightweight
 *    `selectedComposerIds` / `lastFocusedComposerIds` pointers. Freshly-opened
 *    workspaces use this schema, so reading `allComposers` alone yielded nothing.
 *
 * We union all three sources (de-duplicated) so both schemas work.
 */
export function parseComposerIds(rawJson: string): string[] {
  if (!rawJson) return [];

  let data: any;
  try {
    data = JSON.parse(rawJson);
  } catch {
    return [];
  }

  const ids = new Set<string>();
  for (const c of data.allComposers || []) {
    if (c?.composerId) ids.add(c.composerId);
  }
  for (const id of data.selectedComposerIds || []) {
    if (id) ids.add(id);
  }
  for (const id of data.lastFocusedComposerIds || []) {
    if (id) ids.add(id);
  }
  return [...ids];
}

/** Turns from the global cursorDiskKV bubbles of each conversation, in conversation order. */
function extractBubbles(
  globalDbPath: string,
  composerIds: string[],
  startTime: Date,
  notes: string[],
): { turns: TraceTurn[]; models: string[] } {
  const turns: TraceTurn[] = [];
  const models: string[] = [];

  for (const composerId of composerIds) {
    let order: string[] = [];
    let bubbles: any[];
    try {
      const cd = sqliteJsonRows(
        globalDbPath,
        `SELECT json_object('h', json_extract(value, '$.fullConversationHeadersOnly')) FROM cursorDiskKV ` +
          `WHERE key = 'composerData:${composerId}' AND json_valid(value)`,
      );
      const raw = cd[0]?.h;
      const headers = typeof raw === "string" ? JSON.parse(raw) : raw || [];
      order = Array.isArray(headers) ? headers.map((h: any) => h?.bubbleId).filter(Boolean) : [];
      bubbles = sqliteJsonRows(
        globalDbPath,
        `SELECT json_object(` +
          `'k', key, 'type', json_extract(value, '$.type'), 'text', substr(json_extract(value, '$.text'), 1, 4000), ` +
          `'createdAt', json_extract(value, '$.createdAt'), 'model', json_extract(value, '$.modelInfo.modelName'), ` +
          `'tool', json_extract(value, '$.toolFormerData.name'), 'toolName', json_extract(value, '$.toolFormerData.toolName'), ` +
          `'toolType', json_extract(value, '$.toolFormerData.type'), ` +
          `'params', substr(coalesce(json_extract(value, '$.toolFormerData.rawArgs'), json_extract(value, '$.toolFormerData.params'), ` +
          `json_extract(value, '$.toolFormerData.parameters')), 1, 600), ` +
          `'code', substr(json_extract(value, '$.codeBlocks'), 1, 3000)` +
          `) FROM cursorDiskKV WHERE key >= 'bubbleId:${composerId}:' AND key < 'bubbleId:${composerId};' AND json_valid(value)`,
      );
    } catch (err) {
      notes.push(`Cursor messages: ${sqliteFailure(err)}`);
      continue;
    }

    const byId = new Map<string, any>();
    for (const b of bubbles) byId.set(String(b.k).split(":")[2], b);
    const ordered = order.length
      ? order.map((id) => byId.get(id)).filter(Boolean)
      : [...byId.values()].sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));

    for (const bubble of ordered) {
      const createdAt = bubble.createdAt;
      if (createdAt) {
        const t = new Date(createdAt);
        if (!Number.isNaN(t.getTime()) && t < startTime) continue;
      }
      // The selected model sits on user and tool-only bubbles too, so collect it before filtering turns.
      if (bubble.model) models.push(bubble.model);
      const timestamp = createdAt == null ? undefined : typeof createdAt === "number" ? new Date(createdAt).toISOString() : String(createdAt);
      const text = String(bubble.text || "");

      if (bubble.type === 1) {
        if (text.trim() && !isInjectedUserText(text)) turns.push({ role: "user", content: text.slice(0, 2000), timestamp });
      } else if (bubble.type === 2) {
        let content = text.trim();
        if (!content && bubble.code) {
          try {
            const blocks = JSON.parse(bubble.code);
            if (Array.isArray(blocks)) {
              content = blocks.map((b: any) => `[${b.languageId || "code"}] ${String(b.content || "").slice(0, 500)}`).join("\n");
            }
          } catch {
            // truncated code blocks are left out
          }
        }
        const toolName = bubble.tool || bubble.toolName || bubble.toolType;
        const toolCalls = toolName ? [{ name: String(toolName), input: cleanToolInput(String(bubble.params ?? "")).input.slice(0, 500), output: "" }] : undefined;
        if (content || toolCalls) {
          turns.push({ role: "assistant", content: (content || "[tool use]").slice(0, 2000), timestamp, tool_calls: toolCalls });
        }
      }
    }
  }

  return { turns, models };
}

/**
 * Turns from a Cursor agent transcript (~/.cursor/projects/<ws>/agent-transcripts/*.jsonl),
 * used when the plugin linked a conversation the state database doesn't show.
 * The format isn't documented: lines look like `{ role, message: { content } }`
 * (Anthropic-style blocks) and carry no tool outputs, so this reads defensively.
 * Lines with a timestamp before the start are dropped.
 */
export function parseCursorTranscript(content: string, startTime: Date): { turns: TraceTurn[]; models: string[] } {
  const turns: TraceTurn[] = [];
  const models: string[] = [];
  for (const raw of content.split("\n")) {
    if (!raw.trim()) continue;
    let rec: any;
    try {
      rec = JSON.parse(raw);
    } catch {
      continue;
    }
    const role = rec?.role ?? rec?.message?.role ?? rec?.type;
    if (role !== "user" && role !== "assistant") continue;
    const timestamp = rec.timestamp ?? rec.createdAt ?? rec.message?.timestamp;
    if (timestamp) {
      const ts = new Date(timestamp);
      if (!Number.isNaN(ts.getTime()) && ts < startTime) continue;
    }
    const model = rec.model ?? rec.message?.model;
    if (typeof model === "string") models.push(model);

    const body = rec.message?.content ?? rec.content ?? rec.text ?? "";
    const blocks: any[] = Array.isArray(body) ? body : [{ type: "text", text: String(body) }];
    const text = blocks
      .filter((b) => b && (b.type === "text" || typeof b === "string"))
      .map((b) => (typeof b === "string" ? b : b.text || ""))
      .join("\n")
      .trim();
    const toolCalls = blocks
      .filter((b) => b && b.type === "tool_use")
      .map((b) => ({
        name: b.name || "tool",
        input: cleanToolInput(b.input).input.slice(0, 500),
        output: "",
      }));

    if (role === "user") {
      if (text && !isInjectedUserText(text)) turns.push({ role, content: text.slice(0, 2000), ...(timestamp ? { timestamp } : {}) });
    } else if (text || toolCalls.length) {
      turns.push({
        role,
        content: (text || "[tool use]").slice(0, 2000),
        ...(timestamp ? { timestamp } : {}),
        ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      });
    }
  }
  return { turns, models };
}
