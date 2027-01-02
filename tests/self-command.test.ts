import { afterEach, describe, expect, it } from "vitest";
import { selfCommand, setSelfCommand, withSelfCommand } from "../src/utils/self-command.js";

describe("selfCommand", () => {
  const npx = "/Users/a/.npm/_npx/12ab/node_modules/@kodwai/cli/dist/bin/kodwai.js";

  it("is the npx call for a copy started with npx", () => {
    expect(selfCommand(npx, {}, "darwin")).toBe("npx @kodwai/cli@latest");
    expect(selfCommand("/x/kodwai.js", { npm_command: "exec" }, "linux")).toBe("npx @kodwai/cli@latest");
  });

  it("uses npx.cmd on Windows, which PowerShell does not block", () => {
    const bin = "C:\\Users\\a\\AppData\\Local\\npm-cache\\_npx\\12ab\\node_modules\\@kodwai\\cli\\dist\\bin\\kodwai.js";
    expect(selfCommand(bin, {}, "win32")).toBe("npx.cmd @kodwai/cli@latest");
  });

  it("is kodwai for an installed copy", () => {
    expect(selfCommand("/usr/local/lib/node_modules/@kodwai/cli/dist/bin/kodwai.js", {}, "linux")).toBe("kodwai");
  });
});

describe("withSelfCommand", () => {
  afterEach(() => setSelfCommand("kodwai"));

  it("leaves hints alone for an installed copy", () => {
    expect(withSelfCommand("  Done:     kodwai submit")).toBe("  Done:     kodwai submit");
  });

  it("rewrites every command hint for npx", () => {
    setSelfCommand("npx @kodwai/cli@latest");
    expect(withSelfCommand("  Done:     kodwai submit")).toBe("  Done:     npx @kodwai/cli@latest submit");
    expect(withSelfCommand("run `kodwai submit`, or drop it with `kodwai abandon`.")).toBe(
      "run `npx @kodwai/cli@latest submit`, or drop it with `npx @kodwai/cli@latest abandon`.",
    );
    expect(withSelfCommand("(kodwai key add)")).toBe("(npx @kodwai/cli@latest key add)");
    expect(withSelfCommand("kodwai challenges --page 2")).toBe("npx @kodwai/cli@latest challenges --page 2");
  });

  it("does not touch the name, folders or a command that is already complete", () => {
    setSelfCommand("npx @kodwai/cli@latest");
    for (const s of ["Connecting to kodwai...", "cd kodwai-demo", "kodwai collects:", "npx @kodwai/cli@latest submit", "kodwai status-page", "https://www.kodwai.com"]) {
      expect(withSelfCommand(s)).toBe(s);
    }
  });
});
