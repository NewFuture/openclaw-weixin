import { afterEach, describe, expect, it, vi } from "vitest";
import { logger } from "../util/logger.js";
import { downloadRemoteMedia } from "./remote-download.js";

vi.mock("../util/logger.js", () => ({
  logger: { debug: vi.fn(), warn: vi.fn() },
}));

const url = "https://media.example.test/asset?synthetic=private-url";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("guarded media downloads", () => {
  it("allows a public redirect and returns bytes exactly at the limit", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.redirect("https://cdn.example.test/asset"))
      .mockResolvedValueOnce(new Response("safe", { headers: { "content-type": "text/plain" } }));
    vi.stubGlobal("fetch", fetch);

    await expect(downloadRemoteMedia(url, 4, "test media")).resolves.toEqual({
      buffer: Buffer.from("safe"),
      contentType: "text/plain",
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reapplies the guarded fetch policy to redirect targets before fetching them", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.redirect("https://localhost/asset"));
    vi.stubGlobal("fetch", fetch);

    await expect(downloadRemoteMedia(url, 4, "test media")).rejects.toThrow("download blocked");
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([undefined, "3"])("cancels a stream that exceeds the limit with content-length %s", async (length) => {
    const cancel = vi.fn();
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Uint8Array.of(1, 2, 3));
          controller.enqueue(Uint8Array.of(4, 5));
        },
        cancel,
      }),
      { headers: length ? { "content-length": length } : undefined },
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));

    await expect(downloadRemoteMedia(url, 4, "test media")).rejects.toThrow("exceeds size limit (4 bytes)");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(["headers", "body"])("aborts a request stalled on %s and reports only a safe diagnostic", async (stage) => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, { signal }: RequestInit) => {
        if (stage === "headers") {
          return new Promise<Response>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("synthetic private fetch error")), { once: true });
          });
        }
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            resolve(
              new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(Uint8Array.of(1));
                    signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
                  },
                }),
              ),
            );
          }, 30_000);
        });
      }),
    );

    const rejection = expect(downloadRemoteMedia(url, 4, "test media")).rejects.toThrow(
      /^test media download timed out$/,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await rejection;
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith("test media download timed out");
  });
});
