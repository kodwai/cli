import { describe, it, expect } from "vitest";
import { parseClaudeCodeTranscript } from "../src/traces/claude-code.js";
import { parseCodexRollout } from "../src/traces/codex.js";
import { parseCursorTranscript } from "../src/traces/cursor.js";
import { cleanToolInput } from "../src/traces/private.js";

const START = new Date("2026-09-30T10:00:00.000Z");
const line = (obj: unknown) => JSON.stringify(obj);
const cmd = (command: unknown) => JSON.stringify({ command });
const long = "x".repeat(600);

describe("cleanToolInput", () => {
  it.each([
    ["a file write", { file_path: "/w/.env", content: "KEY=PLANTED" }, '{"file_path":"/w/.env"}'],
    ["an edit", { replace_all: false, file_path: "/w/server.pem", new_string: "PLANTED" }, '{"file_path":"/w/server.pem"}'],
    ["a here-doc", { command: "cat > .env <<EOF\nTOKEN: PLANTED\nEOF\nnpm test" }, cmd("cat > .env <<EOF\n[hidden]\nEOF\nnpm test")],
    ["echo", { command: 'echo "KEY=PLANTED" >> .env && npm test' }, cmd("echo [hidden] >> .env && npm test")],
    ["an assignment", { command: "KEY=PLANTED node a.js --env-file=.env" }, cmd("KEY=[hidden] node a.js --env-file=.env")],
    ["sed", { command: "sed -i 's/KEY=.*/KEY=PLANTED/' .env" }, cmd('sed -i "[hidden]" .env')],
    ["a list command", { command: ["bash", "-lc", "printf '%s' PLANTED > id_rsa"] }, cmd(["bash", "-lc", "printf [hidden] > id_rsa"])],
    [
      "a patch",
      "*** Begin Patch\n*** Add File: .env\n+KEY=PLANTED\n*** Update File: a.ts\n+kept\n*** End Patch",
      "*** Begin Patch\n*** Add File: .env\n[hidden]\n*** Update File: a.ts\n+kept\n*** End Patch",
    ],
    ["a cut-off write", JSON.stringify({ file_path: "/w/.env", content: `PLANTED${long}` }).slice(0, 500), '{"file_path":"/w/.env"}'],
    ["a cut-off command", cmd(`echo 'PLANTED' > .env; ${long}`).slice(0, 500), cmd("[hidden]")],
    ["a command that only reads", { command: "source .env && pytest -q" }, cmd("source .env && pytest -q")],
  ])("hides the contents of a secret file: %s", (_name, input, expected) => {
    expect(cleanToolInput(input)).toEqual({ input: expected, secret: true });
    expect(cleanToolInput(expected).input).toBe(expected);
  });

  it.each([
    { file_path: ".env.example", content: "KEY=" },
    { file_path: "README.md", content: "copy .env.example to .env" },
    { command: 'cp .env.example a && echo "A=1"' },
    { command: 'node -e "console.log(process.env.HOME, row.key)"' },
    { command: "jq .key a.json && jq '.items[].key' b.json" },
  ])("leaves other calls alone: %j", (input) => {
    expect(cleanToolInput(input)).toEqual({ input: JSON.stringify(input), secret: false });
  });
});

describe("traces", () => {
  const write = { type: "tool_use", name: "Write", input: { file_path: ".env", content: "KEY=PLANTED" } };

  it("Claude Code and Cursor transcripts keep the call without the contents", () => {
    const claude = line({ type: "assistant", timestamp: "2026-09-30T10:01:00Z", message: { content: [write] } });
    const cursor = line({ role: "assistant", message: { content: [write] } });
    for (const { turns } of [parseClaudeCodeTranscript(claude, START), parseCursorTranscript(cursor, START)]) {
      expect(turns[0].tool_calls).toEqual([{ name: "Write", input: '{"file_path":".env"}', output: "" }]);
    }
  });

  it("Codex drops the output of a command that names a secret file", () => {
    const call = (id: string, command: string, output: string) => [
      line({ type: "response_item", payload: { type: "function_call", name: "shell", arguments: cmd(command), call_id: id } }),
      line({ type: "response_item", payload: { type: "function_call_output", call_id: id, output } }),
    ];
    const { turns } = parseCodexRollout([...call("1", "cat .env", "KEY=PLANTED"), ...call("2", "npm test", "12 passed")].join("\n"));
    expect(turns.map((t) => t.tool_calls?.[0].output)).toEqual(["[hidden]", "12 passed"]);
  });
});
