import { describe, it, expect } from "vitest";
import { openCommand } from "../src/utils/browser.js";

const LINK = "https://app.kodwai.com/auth/cli?redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2Fcallback&state=abc123";

describe("openCommand", () => {
  it("keeps the whole link inside quotes on Windows, where a bare & ends the command", () => {
    const { cmd, args, verbatim } = openCommand(LINK, "win32");
    expect(verbatim).toBe(true);
    expect([cmd, ...args].join(" ")).toBe(`cmd /c start "" "${LINK}"`);
  });

  it("does not let a quote in the link end the quoting on Windows", () => {
    const { args } = openCommand('https://x.test/?a="&calc', "win32");
    expect(args.at(-1)).toBe('"https://x.test/?a=%22&calc"');
  });

  it("passes the link as one plain argument elsewhere", () => {
    expect(openCommand(LINK, "darwin")).toEqual({ cmd: "open", args: [LINK], verbatim: false });
    expect(openCommand(LINK, "linux")).toEqual({ cmd: "xdg-open", args: [LINK], verbatim: false });
  });
});
