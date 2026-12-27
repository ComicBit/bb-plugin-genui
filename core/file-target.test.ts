import { describe, expect, it } from "vitest";
import { fileOpenTarget } from "./file-target";

describe("fileOpenTarget", () => {
  it("places paths of a POSIX host", () => {
    const roots = { storage: "/home/u/.bb/thread-storage/thr_1", workspace: "/work/repo" };
    expect(fileOpenTarget("src/a.ts", roots)).toEqual({ kind: "workspace", path: "src/a.ts" });
    expect(fileOpenTarget("$BB_THREAD_STORAGE/a.json", roots)).toEqual({ kind: "thread-storage", path: "a.json" });
    expect(fileOpenTarget("/work/repo/src/a.ts", roots)).toEqual({ kind: "workspace", path: "src/a.ts" });
    expect(fileOpenTarget("/tmp/a.png", roots)).toEqual({ kind: "host", path: "/tmp/a.png" });
    expect(fileOpenTarget("/work/repo/../a.ts", roots)).toBeNull();
  });

  it("places paths of a Windows host", () => {
    const roots = { storage: "C:\\bb\\thread-storage\\thr_1", workspace: "E:\\work\\repo" };
    expect(fileOpenTarget("src/a.ts", roots)).toEqual({ kind: "workspace", path: "src/a.ts" });
    expect(fileOpenTarget("$BB_THREAD_STORAGE/a.json", roots)).toEqual({ kind: "thread-storage", path: "a.json" });
    expect(fileOpenTarget("e:/Work/repo/src/A.ts", roots)).toEqual({ kind: "workspace", path: "src/A.ts" });
    expect(fileOpenTarget("C:\\bb\\thread-storage\\thr_1\\x\\a.json", roots)).toEqual({ kind: "thread-storage", path: "x/a.json" });
    expect(fileOpenTarget("/tmp/a.png", roots)).toEqual({ kind: "host", path: "/tmp/a.png" });
    for (const outside of ["E:\\work\\repo2\\a.ts", "E:\\work\\repo\\..\\a.ts", "D:\\work\\repo\\a.ts", "C:\\..\\..\\a.ts", "\\\\nas\\team\\a.ts"]) {
      expect(fileOpenTarget(outside, roots)).toBeNull();
    }
  });

  it("places paths of a workspace on a share", () => {
    const roots = { storage: null, workspace: "\\\\nas\\team\\repo" };
    expect(fileOpenTarget("\\\\nas\\team\\repo\\src\\a.ts", roots)).toEqual({ kind: "workspace", path: "src/a.ts" });
  });
});
