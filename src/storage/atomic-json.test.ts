import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { redactError } from "../util/redact.js";
import { writeJsonFileAtomic } from "./atomic-json.js";

let dir: string;
let snapshot: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-weixin-snapshot-"));
  snapshot = path.join(dir, "snapshot.json");
  fs.writeFileSync(snapshot, '{"value":"old"}', "utf8");
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("writeJsonFileAtomic", () => {
  it.each(["write", "close"])("preserves the previous snapshot and cleans up after a %s failure", (phase) => {
    const error = Object.assign(new Error("synthetic filesystem failure"), { code: "EACCES" });
    if (phase === "write") {
      vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
        throw error;
      });
    } else {
      const close = fs.closeSync.bind(fs);
      vi.spyOn(fs, "closeSync").mockImplementationOnce((fd) => {
        close(fd);
        throw error;
      });
    }

    expect(() => writeJsonFileAtomic(snapshot, { value: "new" })).toThrow(error);
    expect(fs.readFileSync(snapshot, "utf8")).toBe('{"value":"old"}');
    expect(fs.readdirSync(dir)).toEqual(["snapshot.json"]);
  });

  it("keeps the write failure identifiable when temporary-file cleanup also fails", () => {
    const writeError = Object.assign(new Error(`synthetic write failure at ${snapshot}`), { code: "ENOSPC" });
    const cleanupError = Object.assign(new Error(`synthetic cleanup failure at ${snapshot}`), { code: "EPERM" });
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw writeError;
    });
    vi.spyOn(fs, "rmSync").mockImplementationOnce(() => {
      throw cleanupError;
    });
    const diagnostics = vi.fn<(error: unknown) => void>();

    try {
      writeJsonFileAtomic(snapshot, { value: "new" });
    } catch (error) {
      diagnostics(error);
    }

    expect(diagnostics).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cause: writeError, errors: [writeError, cleanupError] }),
    );
    expect(redactError(diagnostics.mock.calls[0]?.[0])).toBe("AggregateError(code=ENOSPC)");
    expect(fs.readFileSync(snapshot, "utf8")).toBe('{"value":"old"}');
  });
});
