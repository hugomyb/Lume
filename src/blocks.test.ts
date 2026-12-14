import { describe, expect, it } from "vitest";
import { plainOutput } from "./blocks";

describe("plainOutput", () => {
  it("drops escapes, OSC and the zsh PROMPT_SP marker", () => {
    const raw =
      "adduser.conf\r\nalsa\r\n\x1b[7m%\x1b[27m" + " ".repeat(20) + "\r \r\x1b]2;hugo@host:~\x07\x1b]7;file://host/home/hugo\x07";
    expect(plainOutput(raw)).toBe("adduser.conf\nalsa");
  });
  it("applies carriage-return overwrites", () => {
    expect(plainOutput("10%\r50%\r100%\ndone")).toBe("100%\ndone");
  });
});
