import { isSecretFile } from "../utils/collect.js";

/**
 * Keeps the contents of secret files (.env, keys, credentials) out of the agent's tool calls.
 * A call that names such a file is kept, so the session still reads in order: a file edit keeps
 * only the path, a command keeps its shape without the values, and the output is dropped.
 * Text the person or the agent wrote in the conversation is not touched.
 * The api applies the same rule on arrival (app/services/private_traces.py). Keep them in step.
 */
export const HIDDEN = "[hidden]";

const PATH_KEYS = ["file_path", "path", "notebook_path", "target_file", "filePath", "relativeWorkspacePath"];
const COMMAND_KEYS = ["command", "cmd"];

const KEY_FILE = /\.(pem|key|p12|pfx|keystore|jks)$/i;
const WORDS = /[\s'"`;|&<>()=,:{}]+/;
// A quoted string, also one that was cut off before its closing quote.
const QUOTED = /"(?:[^"\\]|\\[\s\S])*(?:"|$)|'[^']*(?:'|$)/g;
const HERE_DOC = /(?<!<)(<<-?[ \t]*(['"]?)([\w.-]+)\2[^\n]*\n)[\s\S]*?(^[ \t]*\3[ \t]*$|(?![\s\S]))/gm;
const HERE_STRING = /<<<[ \t]*[^\s"']\S*/g;
const ASSIGNMENT = /\b([A-Za-z_]\w*)=(?!["'])(\S+)/g;
const PRINTED = /\b(echo|printf)\b[^|;&<>\n]*/g;
const PATCH_FILE = /^(\*\*\* (?:Add|Update) File: (.+)\n)[\s\S]*?(?=^\*\*\* (?!Move to)|(?![\s\S]))/gm;

function secretWord(word: string): boolean {
  const name = word.split(/[/\\]/).pop() ?? "";
  // `.key` and `.items[].key` are fields in a jq or JavaScript expression, not key files.
  if (KEY_FILE.test(name) && (name.lastIndexOf(".") === 0 || name.includes("["))) return false;
  return isSecretFile(name);
}

/** True when a shell command or patch names a secret file. */
export function namesSecretFile(text: string): boolean {
  // Inline code (`node -e "a.key"`) is full of words that look like key files, so those count outside of it only.
  const bare = text.replace(QUOTED, (q) => (/[\s()]/.test(q) ? " " : q));
  return (
    text.split(WORDS).some((w) => !KEY_FILE.test(w) && secretWord(w)) ||
    bare.split(WORDS).some((w) => KEY_FILE.test(w) && secretWord(w))
  );
}

function cleanPatch(text: string): string {
  return text.replace(PATCH_FILE, (section, header: string, path: string) =>
    secretWord(path.trim()) ? `${header}${HIDDEN}\n` : section,
  );
}

function cleanCommand(text: string): string {
  if (/^\*\*\* Begin Patch/.test(text)) return cleanPatch(text);
  if (!namesSecretFile(text)) return text;
  return text
    .replace(HERE_DOC, (_all, start: string, _quote, _word, end: string) => `${start}${HIDDEN}${end && `\n${end}`}`)
    .replace(HERE_STRING, `<<< ${HIDDEN}`)
    .replace(QUOTED, (q) => (secretWord(q.slice(1, -1)) && !/\s/.test(q) ? q : `"${HIDDEN}"`))
    .replace(ASSIGNMENT, (all, name: string, value: string) => (secretWord(value) ? all : `${name}=${HIDDEN}`))
    .replace(PRINTED, `$1 ${HIDDEN} `);
}

export interface CleanCall {
  input: string;
  /** The call names a secret file, so its output may show the contents. */
  secret: boolean;
}

/** A tool call's input as text, without the contents of secret files. */
export function cleanToolInput(input: unknown): CleanCall {
  const text = typeof input === "string" ? input : JSON.stringify(input ?? "");
  let data: any = input;
  if (typeof input === "string") {
    try {
      data = JSON.parse(input);
    } catch {
      return cleanUnparsed(text);
    }
  }
  if (typeof data === "string") return cleanUnparsed(data);
  if (!data || typeof data !== "object" || Array.isArray(data)) return { input: text, secret: false };

  const paths = PATH_KEYS.filter((k) => typeof data[k] === "string");
  if (paths.some((k) => secretWord(data[k]))) {
    return { input: JSON.stringify(Object.fromEntries(paths.map((k) => [k, data[k]]))), secret: true };
  }
  const clean = { ...data };
  let secret = false;
  for (const key of COMMAND_KEYS) {
    const parts: unknown[] = Array.isArray(data[key]) ? data[key] : [data[key]];
    if (!parts.some((p) => typeof p === "string" && namesSecretFile(p))) continue;
    secret = true;
    const cleaned = parts.map((p) => (typeof p === "string" ? cleanCommand(p) : p));
    clean[key] = Array.isArray(data[key]) ? cleaned : cleaned[0];
  }
  return { input: secret ? JSON.stringify(clean) : text, secret };
}

/** Input that is not JSON: a patch sent as plain text, or JSON that was cut off in the middle. */
function cleanUnparsed(text: string): CleanCall {
  const path = new RegExp(`"(${PATH_KEYS.join("|")})"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
  if (path) {
    return secretWord(path[2]) ? { input: `{"${path[1]}":"${path[2]}"}`, secret: true } : { input: text, secret: false };
  }
  if (/^\*\*\* Begin Patch/.test(text)) {
    const cleaned = cleanPatch(text);
    return { input: cleaned, secret: cleaned !== text };
  }
  const command = new RegExp(`[{,]\\s*"(${COMMAND_KEYS.join("|")})"\\s*:`).exec(text);
  // The quotes of a cut-off command no longer pair up, so nothing of it is safe to keep.
  if (command && namesSecretFile(text.replace(/\\[nrt"]/g, " "))) {
    return { input: `{"${command[1]}":"${HIDDEN}"}`, secret: true };
  }
  return { input: text, secret: false };
}
