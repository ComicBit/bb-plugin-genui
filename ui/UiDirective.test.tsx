// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiDirective } from "./UiDirective";

type ConnectionEvent = { state: "connected" | "connecting" | "disconnected"; reconnected: boolean; reconnectDelayMs: number | null };
type ConnectionListener = (event: ConnectionEvent) => void;

const { rpc, sdk, connectionListeners, unsubscribeSpy } = vi.hoisted(() => {
  const connectionListeners = new Set<ConnectionListener>();
  const unsubscribeSpy = vi.fn();
  const rpc = {
    call: vi.fn(),
  };
  const sdk = {
    subscribe: vi.fn((args: { event: string; callback: ConnectionListener }) => {
      if (args.event === "realtime:connection") {
        connectionListeners.add(args.callback);
      }
      return () => {
        connectionListeners.delete(args.callback);
        unsubscribeSpy();
      };
    }),
  };
  return { rpc, sdk, connectionListeners, unsubscribeSpy };
});

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  useComposers: () => [],
  useSdk: () => sdk,
  useBbNavigate: () => ({}),
  useRpc: () => rpc,
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
  Markdown: ({ content }: { content: string }) => <p>{content}</p>,
  experimental_Icon: () => <span aria-hidden="true" />,
}));
vi.mock("./useSuperseded", () => ({ useSuperseded: () => false, useReplyIndex: () => null }));

const UI_ID = "abcdef0123";
const SOURCE = `::ui{id="${UI_ID}"}`;
const MESSAGE = { id: "thr_1:assistant:1", threadId: "thr_1", turnId: "turn_1", projectId: "proj_1" };

let container: HTMLDivElement;
let root: Root;

function renderDirective(id = UI_ID): void {
  act(() => {
    root.render(
      <UiDirective
        attributes={{ id }}
        source={`::ui{id="${id}"}`}
        message={MESSAGE}
        openWorkspaceFile={null}
      />,
    );
  });
}

function emitConnection(state: ConnectionEvent["state"]): void {
  act(() => {
    for (const listener of [...connectionListeners]) {
      listener({ state, reconnected: state === "connected", reconnectDelayMs: null });
    }
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  rpc.call.mockReset();
  sdk.subscribe.mockClear();
  unsubscribeSpy.mockClear();
  connectionListeners.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("UiDirective RPC recovery", () => {
  it("auto-retries a transient get_ui failure after 1000ms while staying in loading state", async () => {
    rpc.call
      .mockRejectedValueOnce(new Error("WebSocket disconnected"))
      .mockResolvedValueOnce({ source: 'Text("Recovered UI")', language: "ui" });

    renderDirective();
    await act(async () => {
      await Promise.resolve();
    });

    expect(rpc.call).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="status"]')).not.toBeNull();
    expect(container.textContent).not.toContain("UI unavailable");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(999);
    });
    expect(rpc.call).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(rpc.call).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).toContain("Recovered UI");
    expect(sdk.subscribe).not.toHaveBeenCalled();
  });

  it("exhausts two auto-retries (1000ms then 3000ms), shows Retry, and reloads when realtime reconnects", async () => {
    rpc.call
      .mockRejectedValueOnce(new Error("Plugin reloading"))
      .mockRejectedValueOnce(new Error("Plugin reloading"))
      .mockRejectedValueOnce(new Error("Plugin reloading"))
      .mockResolvedValueOnce({ source: 'Text("Back online")', language: "ui" });

    renderDirective();
    await act(async () => {
      await Promise.resolve();
    });
    expect(rpc.call).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(rpc.call).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="status"]')).not.toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_999);
    });
    expect(rpc.call).toHaveBeenCalledTimes(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(rpc.call).toHaveBeenCalledTimes(3);
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.textContent).toContain("UI unavailable (Plugin reloading)");
    const retryButton = container.querySelector("button");
    expect(retryButton?.textContent).toBe("Retry");
    expect(sdk.subscribe).toHaveBeenCalledTimes(1);
    expect(connectionListeners.size).toBe(1);

    // Non-connected events do not trigger a reload.
    emitConnection("disconnected");
    emitConnection("connecting");
    expect(rpc.call).toHaveBeenCalledTimes(3);

    // Reconnecting triggers an automatic retry and unsubscribes once leaving failed.
    await act(async () => {
      emitConnection("connected");
      await Promise.resolve();
    });
    expect(rpc.call).toHaveBeenCalledTimes(4);
    expect(container.textContent).toContain("Back online");
    expect(connectionListeners.size).toBe(0);
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
  });

  it("fails immediately on UI not found without scheduling retries, and reloads cleanly on manual Retry", async () => {
    rpc.call
      .mockRejectedValueOnce(new Error(`UI ${UI_ID} not found`))
      .mockResolvedValueOnce({ source: 'Text("Found on retry")', language: "ui" });

    renderDirective();
    await act(async () => {
      await Promise.resolve();
    });

    expect(rpc.call).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(sdk.subscribe).not.toHaveBeenCalled();
    expect(container.textContent).toContain(`UI unavailable (UI ${UI_ID} not found): ${SOURCE}`);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(rpc.call).toHaveBeenCalledTimes(1);

    const retryButton = container.querySelector("button");
    expect(retryButton?.textContent).toBe("Retry");
    await act(async () => {
      retryButton!.click();
      await Promise.resolve();
    });

    expect(rpc.call).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Found on retry");
  });

  it("cleans up pending retry timers on unmount", async () => {
    rpc.call.mockRejectedValue(new Error("Temporary network blip"));

    renderDirective();
    await act(async () => {
      await Promise.resolve();
    });
    expect(rpc.call).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(rpc.call).toHaveBeenCalledTimes(1);
  });

  it("cleans up the realtime:connection subscription on unmount while failed", async () => {
    rpc.call.mockRejectedValue(new Error("Gateway unavailable"));

    renderDirective();
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });

    expect(rpc.call).toHaveBeenCalledTimes(3);
    expect(connectionListeners.size).toBe(1);

    act(() => root.unmount());
    expect(connectionListeners.size).toBe(0);
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
  });
});
