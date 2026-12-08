// BB draws the right-pane browser as a native view that paints over the page,
// so any full-window overlay must tell BB to hide it. BB core counts open modals
// in a shared window counter and hides the view while it is above zero; this
// joins that counter for as long as the caller is mounted.
import { useLayoutEffect } from "react";

const COUNT = Symbol.for("bb.browser-dimming-modal-count.v1");
const CHANGE = "bb:browser-dimming-modal-change";

function bump(by: number) {
  const host = window as unknown as Record<symbol, number | undefined>;
  host[COUNT] = Math.max(0, (host[COUNT] ?? 0) + by);
  window.dispatchEvent(new Event(CHANGE));
}

export function useHideNativeBrowser(): void {
  useLayoutEffect(() => {
    bump(1);
    return () => bump(-1);
  }, []);
}
