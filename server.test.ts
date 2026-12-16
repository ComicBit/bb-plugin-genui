import type { PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import plugin, { parseExcludedProviders } from "./server";

function makeContext(overrides?: {
  threadId?: string;
  parentThreadId?: string | null;
  providerId?: string;
  originPluginId?: string | null;
  audience?: string;
}): PluginAgentConfigurationContext {
  return {
    pluginMetadata: overrides?.audience !== undefined ? { audience: overrides.audience } : {},
    thread: {
      id: overrides?.threadId ?? "thr_test",
      title: null,
      parentThreadId: overrides?.parentThreadId ?? null,
      sourceThreadId: null,
    },
    project: {
      id: "proj_test",
      kind: "standard",
      name: "Test",
      gitRemoteUrl: null,
    },
    environment: {
      id: "env_test",
      name: null,
      path: "/tmp/test",
      branchName: null,
      workspaceProvisionType: null,
    },
    host: { id: "host_test", name: "local" },
    provider: {
      id: overrides?.providerId ?? "claude-code",
      model: "test-model",
      capabilities: { supportsNativeUserQuestion: false },
    },
    origin: {
      kind: overrides?.originPluginId ? "fork" : null,
      pluginId: overrides?.originPluginId ?? null,
    },
  };
}

describe("parseExcludedProviders", () => {
  it("parses comma- and whitespace-separated provider IDs case-insensitively", () => {
    expect([...parseExcludedProviders("")]).toEqual([]);
    expect([...parseExcludedProviders(" ,  \n ")]).toEqual([]);
    expect([...parseExcludedProviders("Pi, codex\n  acp-opencode ,")]).toEqual(["pi", "codex", "acp-opencode"]);
  });
});

describe("the plugin's settings", () => {
  it("lists Animations, Excluded providers, and Web lookups", async () => {
    const host = createFakePluginHost({ pluginId: "genui" });
    await plugin(host.bb);
    expect(host.harness.registrations.settingsDescriptors).toMatchObject({
      animations: { type: "boolean", label: "Animations", default: true },
      excludedProviders: { type: "string", label: "Excluded providers", default: "" },
      webLookups: { type: "boolean", label: "Web lookups", default: true },
    });
  });

  it("withholds UI tools and instructions for excluded providers while keeping other providers and bb genui ask active", async () => {
    const host = createFakePluginHost({
      pluginId: "genui",
      settings: { excludedProviders: "Pi, codex" },
    });
    await plugin(host.bb);
    const contribute = host.harness.registrations.instructionProvider;
    expect(contribute).not.toBeNull();

    // Excluded provider on a top-level thread gets neither tools nor instructions.
    const piConfig = await host.harness.resolveAgentConfiguration(makeContext({ threadId: "thr_pi", providerId: "pi" }));
    expect(piConfig.tools).toEqual([]);
    expect(piConfig.instructions).toBeNull();
    expect(contribute!({ threadId: "thr_pi", projectId: "proj_test" })).toBeNull();

    // Excluded provider on a side-chat also gets nothing.
    const sideChatConfig = await host.harness.resolveAgentConfiguration(
      makeContext({ threadId: "thr_side", providerId: "codex", originPluginId: "side-chat" }),
    );
    expect(sideChatConfig.tools).toEqual([]);
    expect(sideChatConfig.instructions).toBeNull();
    expect(contribute!({ threadId: "thr_side", projectId: "proj_test" })).toBeNull();

    // Non-excluded provider still receives tools and all instruction sections.
    const claudeConfig = await host.harness.resolveAgentConfiguration(
      makeContext({ threadId: "thr_claude", providerId: "claude-code" }),
    );
    expect(claudeConfig.tools.map((t) => t.name)).toEqual(["check_ui", "ui_examples"]);
    expect(claudeConfig.instructions).toBeTruthy();
    expect(contribute!({ threadId: "thr_claude", projectId: "proj_test" })).toBeTruthy();

    // Explicit `bb genui ask` (audience: "person") still gets UI instructions even on an excluded provider.
    const askConfig = await host.harness.resolveAgentConfiguration(
      makeContext({ threadId: "thr_ask", parentThreadId: "thr_pi", providerId: "pi", audience: "person" }),
    );
    expect(askConfig.tools.map((t) => t.name)).toEqual(["check_ui", "ui_examples"]);
    expect(askConfig.instructions).toBeTruthy();
    expect(contribute!({ threadId: "thr_ask", projectId: "proj_test" })).toBeTruthy();

    // Live setting updates take effect on subsequent configure calls.
    await host.harness.setSettings({ excludedProviders: "" });
    const piAfterClear = await host.harness.resolveAgentConfiguration(makeContext({ threadId: "thr_pi", providerId: "pi" }));
    expect(piAfterClear.tools.map((t) => t.name)).toEqual(["check_ui", "ui_examples"]);
    expect(piAfterClear.instructions).toBeTruthy();
    expect(contribute!({ threadId: "thr_pi", projectId: "proj_test" })).toBeTruthy();
  });
});
