import { describe, expect, it } from "vitest";
import { countSpecComponents, summarizeMessagesUsage } from "./usage";

describe("core/usage", () => {
  it("counts nested catalog component calls accurately", () => {
    const spec = [
      "$seats = 5",
      'Card("Pricing", [',
      '  Row([Metric("Seats", $seats), Metric("Total", "$" + ($seats * 29))]),',
      '  Table(["Plan", "Status"], [["Pro", Badge("Active", "good")], ["Free", Badge("Legacy", "neutral")]])',
      "])",
    ].join("\n");
    const { counts, broken } = countSpecComponents(spec);
    expect(broken).toBe(false);
    expect(Object.fromEntries(counts)).toEqual({
      Card: 1,
      Row: 1,
      Metric: 2,
      Table: 1,
      Badge: 2,
    });
  });

  it("summarizes ```ui fences, ```app fences, ::ui directives, and broken blocks", async () => {
    const messages = [
      'Here is a summary:\n\n```ui\nCard("A", [Text("ok"), Badge("Good", "good")])\n```\n\n```app\n<title>Demo</title><div/>\n```',
      'And a directive:\n\n::ui{id="abc1234567"}\n\nAnd a broken block:\n\n```ui\nCard("Bad", [Text($nope)])\n```',
    ];
    const summary = await summarizeMessagesUsage(messages, async (id) =>
      id === "abc1234567" ? { source: 'Card("B", [Metric("Latency", "4ms")])', language: "ui" } : null,
    );
    expect(summary.uiBlocks).toBe(3);
    expect(summary.appBlocks).toBe(1);
    expect(summary.directiveBlocks).toBe(1);
    expect(summary.brokenBlocks).toBe(1);
    expect(summary.components).toEqual({
      Card: { calls: 3, blocks: 3 },
      Text: { calls: 2, blocks: 2 },
      Badge: { calls: 1, blocks: 1 },
      Metric: { calls: 1, blocks: 1 },
    });
  });
});
