// @vitest-environment jsdom
// An Image in the thread: as tall as the window allows, zoomed and panned in
// place, and full screen only when asked for.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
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
let width: MockInstance<() => number>;
let height: MockInstance<() => number>;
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
  width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(FRAME.width);
  height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(FRAME.height);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, FRAME.width, FRAME.height));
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
/** The layout every Image sees from now on, then the resize the browser reports for it. */
const resize = (size: { width: number; height: number }) => {
  width.mockReturnValue(size.width);
  height.mockReturnValue(size.height);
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

  it("takes gestures on the picture's frame only, not the surface's gutters", () => {
    const frame = picture().parentElement!;
    expect(frame.className).toContain("cursor-zoom-in");
    expect(frame.parentElement!.className).not.toContain("cursor-zoom-in");
    act(() => {
      frame.parentElement!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    });
    expect(picture().style.transform).toBe("");
  });
});
