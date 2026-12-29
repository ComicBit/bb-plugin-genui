// The `::ui{id="…"}` message directive renders UIs and sandboxed HTML apps
// published by the `render_ui` tool (and legacy UIs stored by the earlier
// show_ui pilot). Delegates to Fence so directives and ```ui/```app fences
// share the exact same answer sheet, file opening, motion and supersession.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useRpc, useSdk, type PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { Fence, useThreadActions, type FenceLanguage } from "./Fence";
import { useMotionScope } from "./components/motion";

const UI_ID = /^[a-z0-9]{10}$/;
const NOT_FOUND_ERROR = /\bUI [a-z0-9]{10} not found\b/i;
const RETRY_DELAYS_MS = [1_000, 3_000] as const;

function isNotFoundError(message: string): boolean {
  return NOT_FOUND_ERROR.test(message);
}

export function UiDirective({ attributes, source, message }: PluginMessageDirectiveProps) {
  const id = attributes.id;
  if (id === undefined || !UI_ID.test(id)) {
    return (
      <Notice>
        Invalid UI directive: <code className="font-mono">{source}</code>
      </Notice>
    );
  }
  return (
    <StoredUi
      key={id}
      id={id}
      threadId={message.threadId}
      messageId={message.id}
      directive={source}
    />
  );
}

type Load =
  | { status: "loading" }
  | { status: "failed"; message: string; permanent: boolean }
  | { status: "ready"; source: string; language: FenceLanguage };

function StoredUi({
  id,
  threadId,
  messageId,
  directive,
}: {
  id: string;
  threadId: string;
  /** The assistant message holding the directive. */
  messageId: string;
  directive: string;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const actions = useThreadActions();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => {
    setLoad({ status: "loading" });
    setAttempt((count) => count + 1);
  }, []);

  useEffect(() => {
    let live = true;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retries = 0;

    setLoad((current) => (current.status === "loading" ? current : { status: "loading" }));

    const fetchUi = () => {
      rpc.call("get_ui", { id }).then(
        ({ source, language }) => {
          if (live) setLoad({ status: "ready", source, language: language ?? "ui" });
        },
        (cause: unknown) => {
          if (!live) return;
          const message = cause instanceof Error ? cause.message : String(cause);
          const permanent = isNotFoundError(message);
          const delay = permanent ? undefined : RETRY_DELAYS_MS[retries];
          if (delay !== undefined) {
            retries += 1;
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (live) fetchUi();
            }, delay);
            return;
          }
          setLoad({ status: "failed", message, permanent });
        },
      );
    };

    fetchUi();

    return () => {
      live = false;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [rpc, id, attempt]);

  const shouldRetryOnReconnect = load.status === "failed" && !load.permanent;
  useEffect(() => {
    if (!shouldRetryOnReconnect) return;
    return sdk.subscribe({
      event: "realtime:connection",
      callback: ({ state }) => {
        if (state === "connected") retry();
      },
    });
  }, [sdk, shouldRetryOnReconnect, retry]);

  const motion = useMotionScope();

  switch (load.status) {
    case "loading":
      return (
        <div
          {...motion}
          role="status"
          aria-label="Loading UI"
          className="not-prose my-3 h-28 animate-pulse rounded-lg border border-border bg-surface-recessed"
        />
      );
    case "failed":
      return (
        <Notice>
          UI unavailable ({load.message}): <code className="font-mono">{directive}</code>
          <button type="button" onClick={retry} className="ml-2 underline hover:text-foreground">
            Retry
          </button>
        </Notice>
      );
    case "ready":
      return (
        <div data-genui-fence="" data-genui-renderer="directive">
          <Fence
            language={load.language}
            code={load.source}
            complete={true}
            stateKey={`bb.genui.state:${id}`}
            threadId={threadId}
            messageId={messageId}
            fence={0}
            actions={actions}
          />
        </div>
      );
  }
}

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="not-prose my-3 rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
      {children}
    </p>
  );
}
