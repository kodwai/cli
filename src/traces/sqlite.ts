import { execFileSync } from "node:child_process";

/**
 * Run one read-only query with the sqlite3 CLI and return its rows.
 *
 * The query must select a single `json_object(...)` column, so every row is one
 * line of JSON whatever the values contain (no `key|value` splitting). The
 * database is opened read-only with a busy timeout, because the agent may be
 * writing to it while the CLI reads. Throws on any failure; callers record why.
 */
export function sqliteJsonRows(dbPath: string, sql: string, timeoutMs = 30_000): any[] {
  const out = execFileSync("sqlite3", ["-readonly", "-cmd", ".timeout 5000", dbPath, sql], {
    encoding: "utf-8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const rows: any[] = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // a row that is not valid JSON is skipped
    }
  }
  return rows;
}

/** Why a sqlite3 call failed, in a few words (never the query or file contents). */
export function sqliteFailure(err: any): string {
  if (err?.code === "ENOENT") return "the sqlite3 command is not installed";
  if (err?.code === "ETIMEDOUT" || err?.signal === "SIGTERM") return "the database query timed out";
  if (err?.code === "ENOBUFS") return "the query output was too large";
  const msg = String(err?.stderr || err?.message || "").toLowerCase();
  if (msg.includes("locked") || msg.includes("busy")) return "the database was locked";
  if (msg.includes("no such table")) return "the database has an unexpected layout";
  return "the database could not be read";
}
