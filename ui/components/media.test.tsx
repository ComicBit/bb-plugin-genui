// @vitest-environment jsdom
// An Image in the thread: as tall as the window allows, zoomed and panned in
// place, and full screen only when asked for.
import { act } from "react";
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

/** A page that already read and decoded `shot.png`, so it is shown on the first frame. */
const loadImage: ImageLoader = Object.assign(async () => ({ ok: true as const, url: "data:image/png;base64,AAAA" }), {
  peek: () => ({ ok: true as const, url: "data:image/png;base64,AAAA" }),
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

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(FRAME.width);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(FRAME.height);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, FRAME.width, FRAME.height));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(
      <UiRuntimeContext value={runtime}>
        <Image props={{ src: "shot.png", alt: "Shot" }} />
      </UiRuntimeContext>,
    ),
  );
});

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
});
