// How to call this CLI again. Most people start it with npx, which leaves no `kodwai` command
// behind, so a hint like "kodwai submit" has to name the npx command for them.

const COMMANDS =
  "abandon|badges|card|challenges|challenge|daily|delete|events|feedback|help|info|key|leaderboard|league|login|logout|" +
  "open|profile|quests|rate|result|share|sprint|start|status|submissions|submit|username|whoami|wrapped";

// "kodwai submit", but not "kodwai-<slug>", "a kodwai page" or "@kodwai/cli".
const HINT = new RegExp(`(?<![\\w@/.-])kodwai (?=(?:${COMMANDS})(?![\\w-]))`, "g");

/** The command that runs this copy again: `kodwai` when installed, else the npx call. */
export function selfCommand(
  binPath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const viaNpx = binPath.replace(/\\/g, "/").includes("/_npx/") || env.npm_command === "exec";
  if (!viaNpx) return "kodwai";
  // Windows PowerShell blocks npx (a script) by default; npx.cmd runs in every Windows shell.
  return `${platform === "win32" ? "npx.cmd" : "npx"} @kodwai/cli@latest`;
}

let self = "kodwai";

/** Called once at startup with the path this copy runs from. */
export function setSelfCommand(command: string): void {
  self = command;
}

/** Text with its `kodwai <command>` hints written the way they work on this machine. */
export function withSelfCommand(text: string): string {
  return self === "kodwai" ? text : text.replace(HINT, `${self} `);
}
