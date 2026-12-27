// @vitest-environment jsdom
// An Image in the thread: as tall as the window allows, zoomed and panned in
// place, and full screen only when asked for.
import { act } from "react";
import type { Size } from "../../core/compare";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiRuntimeContext, type ImageLoader, type UiRuntime } from "../runtime";
import { Image } from "./media";

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_usePluginId: () => "genui",
  experimental_Icon: () => <span aria-hidden="true" />,
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
}));

const PICTURE = { width: 1600, height: 900 };
// The box the picture is laid out in: the column's width, at the picture's ratio.
const FRAME = { width: 640, height: 360 };

/** A page that already read and decoded every picture, so it is shown on the first frame. */
const read = (target: string) => ({ ok: true as const, url: `data:image/png;base64,${btoa(target)}` });
const loadImage: ImageLoader = Object.assign(async (target: string) => read(target), {
  peek: read,
  size: () => PICTURE,
  rememberSize() {},
  forget() {},
});
const runtime: UiRuntime = {
  setValue() {},
  run: async () => {},
  openFile: null,
  loadImage,
  holdHeight: () => () => {},
  readText: null,
  loadAudio: null,
  loadAsset: null,
  superseded: false,
  threadId: null,
  blockKey: null,
};

let container: HTMLDivElement;
let root: Root;
/** The layout the browser gives the surface and the frame centred in it. */
let layout: { surface: Size; frame: Size };
const observers = new Set<() => void>();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  observers.clear();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: () => void) {}
      observe() {
        observers.add(this.callback);
      }
      disconnect() {
        observers.delete(this.callback);
      }
    },
  );
  layout = { surface: FRAME, frame: FRAME };
  const isSurface = (element: HTMLElement) => element.classList.contains("bg-surface-recessed");
  const box = (element: HTMLElement) => (isSurface(element) ? layout.surface : layout.frame);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return box(this).width;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return box(this).height;
  });
  vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
    return this instanceof HTMLElement ? box(this).width : 0;
  });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return this instanceof HTMLElement ? box(this).height : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
    return isSurface(this) ? 0 : (layout.surface.width - layout.frame.width) / 2;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, layout.surface.width, layout.surface.height));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  show("shot.png");
});

const show = (src: string) =>
  act(() =>
    root.render(
      <UiRuntimeContext value={runtime}>
        <Image props={{ src, alt: "Shot" }} />
      </UiRuntimeContext>,
    ),
  );
/** The browser decoding `shown` at `size`. */
const decode = (shown: HTMLImageElement, size: { width: number; height: number }) => {
  Object.defineProperties(shown, { naturalWidth: { value: size.width }, naturalHeight: { value: size.height } });
  act(() => {
    shown.dispatchEvent(new Event("load"));
  });
};
/** The layout every Image sees from now on (a surface as large as its frame unless given), then the resize the browser reports for it. */
const resize = (frame: Size, surface: Size = frame) => {
  layout = { surface, frame };
  act(() => [...observers].forEach((callback) => callback()));
};

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const picture = () => container.querySelector("img")!;
const button = (label: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const press = (label: string) => act(() => button(label).click());
const doubleClick = (x: number, y: number) =>
  act(() => {
    picture().dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: x, clientY: y }));
  });

describe("Image", () => {
  it("is as wide as the picture, down to the column and to the width at which it is as tall as the window allows", () => {
    const box = picture().parentElement!;
    expect(box.style.width).toBe("1600px");
    expect(box.style.maxWidth).toBe(`min(100%, calc(clamp(24rem, 65dvh, 48rem) * ${1600 / 900}))`);
  });

  it("zooms in place from its toolbar, and fits again on reset", () => {
    expect(button("Zoom out").disabled).toBe(true);
    press("Zoom in");
    expect(picture().style.transform).toContain("scale(1.5)");
    expect(button("Zoom out").disabled).toBe(false);

    press("Zoom in");
    press("Zoom out");
    expect(picture().style.transform).toContain("scale(1.5)");

    press("Reset zoom");
    expect(picture().style.transform).toBe("");
    expect(button("Reset zoom").disabled).toBe(true);
  });

  it("zooms in at a double click and back to fit at the next", () => {
    doubleClick(100, 80);
    expect(picture().style.transform).toMatch(/scale\((?!1\))/);
    expect(document.querySelector("[data-genui-viewer]")).toBeNull();

    doubleClick(100, 80);
    expect(picture().style.transform).toBe("");
  });

  it("opens full screen only from its full-size button", () => {
    act(() => picture().click());
    expect(document.querySelector("[data-genui-viewer]")).toBeNull();

    press("Shot. View full size");
    expect(document.querySelector("[data-genui-viewer]")).not.toBeNull();
    expect(container.querySelector("button button")).toBeNull();
  });

  it("opens a picture given while hidden fitted, not at the last one's zoom", () => {
    press("Zoom in");
    expect(picture().style.transform).toContain("scale(1.5)");

    // A closed Details: nothing to measure while the src changes.
    resize({ width: 0, height: 0 });
    show("other.png");
    decode(picture(), PICTURE);
    resize(FRAME);

    expect(picture().style.transform).toBe("");
    expect(button("Zoom out").disabled).toBe(true);
  });

  it("puts its toolbar below a picture too small to float it over, inside the block", () => {
    expect(document.querySelector('[role="group"]')?.getAttribute("data-placement")).toBe("overlay");

    resize({ width: 64, height: 24 });
    const toolbar = document.querySelector('[role="group"]')!;
    expect(toolbar.getAttribute("data-placement")).toBe("below");
    expect(toolbar.className).not.toMatch(/\babsolute\b/);
    expect(toolbar.className).toContain("flex-wrap");
    expect([...toolbar.querySelectorAll("button")].map((control) => control.getAttribute("aria-label"))).toEqual([
      "Zoom out",
      "Zoom in",
      "Reset zoom",
      "Shot. View full size",
    ]);
    press("Zoom in");
    expect(picture().style.transform).toContain("scale(1.5)");

    resize(FRAME);
    expect(document.querySelector('[role="group"]')?.getAttribute("data-placement")).toBe("overlay");
  });

  describe("a square picture in a wider surface", () => {
    const SQUARE = { width: 360, height: 360 };
    const surface = () => picture().parentElement!.parentElement!;
    const on = (target: Element, type: string, init: MouseEventInit & WheelEventInit = {}) => {
      const event = new (type === "wheel" ? WheelEvent : MouseEvent)(type, { bubbles: true, cancelable: true, ...init });
      act(() => {
        target.dispatchEvent(event);
      });
      return event;
    };
    beforeEach(() => resize(SQUARE, FRAME));

    it("zooms across the surface's width, centred in it, not clipped to its frame", () => {
      press("Zoom in");
      // Frame at 140 px; 540 px wide, centred in the 640 px surface at 50 px.
      expect(picture().style.transform).toBe("translate(-90px, -90px) scale(1.5)");
      press("Zoom in");
      // 810 px wide: past both of the surface's edges.
      expect(picture().style.transform).toBe("translate(-225px, -225px) scale(2.25)");
      expect(picture().parentElement!.className).not.toMatch(/\boverflow-hidden\b/);
      expect(surface().className).toMatch(/\boverflow-hidden\b/);
    });

    it("leaves the gutters to the thread while fitted", () => {
      expect(picture().parentElement!.className).toContain("cursor-zoom-in");
      expect(surface().className).not.toContain("cursor");
      on(surface(), "dblclick", { clientX: 5, clientY: 5 });
      expect(picture().style.transform).toBe("");
      expect(on(surface(), "wheel", { ctrlKey: true, deltaY: -100, clientX: 5, clientY: 5 }).defaultPrevented).toBe(false);
      expect(picture().style.transform).toBe("");

      expect(on(picture(), "wheel", { ctrlKey: true, deltaY: -100, clientX: 320, clientY: 180 }).defaultPrevented).toBe(true);
      expect(picture().style.transform).toMatch(/scale\((?!1\))/);
    });

    it("pans and fits from anywhere on the surface once zoomed", () => {
      press("Zoom in");
      press("Zoom in");
      expect(surface().className).toContain("cursor-grab");
      expect(surface().style.touchAction).toBe("none");
      surface().hasPointerCapture = () => true;
      on(surface(), "pointerdown", { button: 0, clientX: 5, clientY: 100 });
      on(surface(), "pointermove", { clientX: 55, clientY: 100 });
      on(surface(), "pointerup", { clientX: 55, clientY: 100 });
      expect(picture().style.transform).toBe("translate(-175px, -225px) scale(2.25)");

      on(surface(), "dblclick", { clientX: 5, clientY: 5 });
      expect(picture().style.transform).toBe("");
      expect(surface().style.touchAction).toBe("");
    });

    it("keeps BB's panel swipes off only where a gesture may start", () => {
      const frame = picture().parentElement!;
      const held = (element: Element) => ["data-no-sidebar-swipe", "data-no-secondary-panel-swipe"].map((name) => element.hasAttribute(name));
      expect(held(frame)).toEqual([true, true]);
      expect(held(surface())).toEqual([false, false]);

      press("Zoom in");
      expect(held(surface())).toEqual([true, true]);
      expect(held(frame)).toEqual([false, false]);

      press("Reset zoom");
      expect(held(frame)).toEqual([true, true]);
      expect(held(surface())).toEqual([false, false]);
    });

    it("keeps a Safari pinch that starts on the picture until it ends, and none that starts in a gutter", () => {
      const gesture = (target: Element, type: string, scale: number, clientX = 320, clientY = 180) => {
        const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), { scale, clientX, clientY });
        act(() => {
          target.dispatchEvent(event);
        });
        return event;
      };
      expect(gesture(picture(), "gesturestart", 1).defaultPrevented).toBe(true);
      gesture(picture(), "gesturechange", 2);
      expect(picture().style.transform).toMatch(/scale\(2\)/);
      // Back to fit with the fingers over a gutter, then out again: still this pinch.
      gesture(surface(), "gesturechange", 1, 5, 5);
      expect(picture().style.transform).not.toMatch(/scale\(2\)/);
      expect(gesture(surface(), "gesturechange", 1.5, 5, 5).defaultPrevented).toBe(true);
      expect(picture().style.transform).toMatch(/scale\(1\.5\)/);
      expect(gesture(surface(), "gestureend", 1.5, 5, 5).defaultPrevented).toBe(true);

      press("Reset zoom");
      expect(gesture(surface(), "gesturestart", 1, 5, 5).defaultPrevented).toBe(false);
      expect(gesture(picture(), "gesturechange", 2).defaultPrevented).toBe(false);
      expect(picture().style.transform).not.toMatch(/scale\((?!1\))/);
      expect(gesture(picture(), "gestureend", 2).defaultPrevented).toBe(false);
    });

    it("draws the zoomed picture again when only the surface resizes", () => {
      resize(SQUARE, { width: 1000, height: 360 });
      press("Zoom in");
      press("Zoom in");
      surface().hasPointerCapture = () => true;
      on(surface(), "pointerdown", { button: 0, clientX: 100, clientY: 100 });
      on(surface(), "pointermove", { clientX: 600, clientY: 100 });
      on(surface(), "pointerup", { clientX: 600, clientY: 100 });
      // Dragged to the right edge: 810 px wide ending at 1000, so at 190 px; the frame is at 320.
      expect(picture().style.transform).toBe("translate(-130px, -225px) scale(2.25)");

      resize(SQUARE, FRAME);
      // 810 px no longer fit in 640: the left edge clamps to the surface's, 140 px left of the frame.
      expect(picture().style.transform).toBe("translate(-140px, -225px) scale(2.25)");
    });
  });
});
