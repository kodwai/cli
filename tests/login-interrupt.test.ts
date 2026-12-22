import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";

class FakePrompt extends EventEmitter {
  question = vi.fn();
  close = vi.fn();
}
const prompt = new FakePrompt();

vi.mock("node:readline", () => ({ createInterface: () => prompt }));
vi.mock("../src/utils/browser.js", () => ({ openBrowser: vi.fn() }));

import { loginWithBrowser } from "../src/utils/auth.js";

describe("Ctrl+C while waiting for the sign-in", () => {
  const wasTTY = process.stdin.isTTY;

  afterEach(() => {
    process.stdin.isTTY = wasTTY;
    vi.restoreAllMocks();
  });

  it("closes the prompt and exits at once", async () => {
    process.stdin.isTTY = true;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    void loginWithBrowser("http://127.0.0.1:9", "http://127.0.0.1:9");
    await vi.waitFor(() => expect(prompt.question).toHaveBeenCalled());
    prompt.emit("SIGINT");

    expect(prompt.close).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(130);
  });
});
