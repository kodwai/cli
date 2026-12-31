import { spawn } from "node:child_process";

/** The command that opens a URL on each platform. Exported for tests. */
export function openCommand(url: string, platform: NodeJS.Platform): { cmd: string; args: string[]; verbatim: boolean } {
  switch (platform) {
    case "darwin":
      return { cmd: "open", args: [url], verbatim: false };
    case "win32":
      // `start` is a cmd builtin; the empty "" is the (required) window title arg.
      // To cmd an unquoted & ends the command, which cut the sign-in link in half. Node only
      // quotes arguments with spaces, so the quotes are written here and passed through as is.
      return { cmd: "cmd", args: ["/c", "start", '""', `"${url.replace(/"/g, "%22")}"`], verbatim: true };
    default:
      return { cmd: "xdg-open", args: [url], verbatim: false };
  }
}

/**
 * Open a URL in the user's default browser, cross-platform.
 * Best-effort: failures are swallowed (the caller always prints the URL too).
 */
export function openBrowser(url: string): void {
  const { cmd, args, verbatim } = openCommand(url, process.platform);
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsVerbatimArguments: verbatim });
    child.on("error", () => {});
    child.unref();
  } catch {
    // ignore — the URL is printed for manual opening
  }
}
