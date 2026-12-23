// The `::ui{id="…"}` message directive renders UIs and sandboxed HTML apps
// published by the `render_ui` tool (and legacy UIs stored by the earlier
// show_ui pilot). Delegates to Fence so directives and ```ui/```app fences
// share the exact same answer sheet, file opening, motion and supersession.
import { useEffect, useState, type ReactNode } from "react";
import { useRpc, type PluginMessageDirectiveProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import { Fence, useThreadActions, type FenceLanguage } from "./Fence";
import { useMotionScope } from "./components/motion";

const UI_ID = /^[a-z0-9]{10}$/;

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
  | { status: "failed"; message: string }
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
  const actions = useThreadActions();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  useEffect(() => {
    let live = true;
    rpc.call("get_ui", { id }).then(
      ({ source, language }) => {
        if (live) setLoad({ status: "ready", source, language: language ?? "ui" });
      },
      (cause: unknown) => {
        if (live) setLoad({ status: "failed", message: cause instanceof Error ? cause.message : String(cause) });
      },
    );
    return () => {
      live = false;
    };
  }, [rpc, id]);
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
