import { useLayoutEffect } from "react";

// BB hides its native in-app browser, which no z-index can cover, while this shared count is above zero.
const COUNT = Symbol.for("bb.browser-dimming-modal-count.v1");
const CHANGE = "bb:browser-dimming-modal-change";

type DimmingWindow = Window & { [COUNT]?: number };

function bump(delta: number) {
  const target = window as DimmingWindow;
  target[COUNT] = (target[COUNT] ?? 0) + delta;
  window.dispatchEvent(new Event(CHANGE));
}

/** Hides BB's in-app browser while `active`, so a modal or full-screen view can cover it. */
export function useBrowserDimmingModal(active: boolean): void {
  useLayoutEffect(() => {
    if (!active) return;
    bump(1);
    return () => bump(-1);
  }, [active]);
}
