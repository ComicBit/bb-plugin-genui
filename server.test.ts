import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin from "./server";

describe("the plugin's settings", () => {
  it("lists Animations, on by default, beside Web lookups", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);
    expect(host.harness.registrations.settingsDescriptors).toMatchObject({
      animations: { type: "boolean", label: "Animations", default: true },
      webLookups: { type: "boolean", label: "Web lookups", default: true },
    });
  });
});

function unwrapToolResult(result: unknown): { text: string; isError: boolean } {
  if (typeof result === "string") return { text: result, isError: false };
  const obj = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
  const first = obj.content?.[0];
  return { text: first?.type === "text" ? (first.text ?? "") : "", isError: Boolean(obj.isError) };
}

describe("render_ui", () => {
  it("validates, stores, and returns a ::ui directive that get_ui and render_markdown resolve", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);

    const spec = 'Card("Status", [Metric("Latency", "12ms", tone: "good")])';
    const { text, isError } = unwrapToolResult(await host.harness.callAgentTool("render_ui", { spec }, { threadId: "thr_test" }));
    expect(isError).toBe(false);
    const match = /^::ui\{id="([a-z0-9]{10})"\}/m.exec(text);
    expect(match).not.toBeNull();
    const id = match![1]!;

    const stored = await host.bb.storage.kv.get(`ui:${id}`);
    expect(stored).toEqual({ source: spec, language: "ui" });

    expect(await host.harness.callRpc("get_ui", { id })).toEqual({ source: spec, language: "ui" });

    const md = await host.harness.callRpc("render_markdown", {
      threadId: "thr_test",
      text: `Summary:\n\n::ui{id="${id}"}\n\nDone.`,
    }) as { markdown: string };
    expect(md.markdown).toContain("**Status**");
    expect(md.markdown).toContain("Latency **12ms**");
    expect(md.markdown).not.toContain("::ui{");
  });

  it("rejects broken specs in-turn without storing a directive", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);

    const { text, isError } = unwrapToolResult(
      await host.harness.callAgentTool("render_ui", { spec: 'Card("Broken", [Text($missing)])' }, { threadId: "thr_test" }),
    );
    expect(isError).toBe(true);
    expect(text).toContain("unknown state `$missing`");
  });

  it("publishes sandboxed HTML apps with language: app", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);

    const html = "<title>Demo</title><main>Hello</main>";
    const { text, isError } = unwrapToolResult(await host.harness.callAgentTool("render_ui", { spec: html }, { threadId: "thr_test" }));
    expect(isError).toBe(false);
    const id = /^::ui\{id="([a-z0-9]{10})"\}/m.exec(text)?.[1];
    expect(id).toBeDefined();

    expect(await host.harness.callRpc("get_ui", { id })).toEqual({ source: html, language: "app" });
  });
});
