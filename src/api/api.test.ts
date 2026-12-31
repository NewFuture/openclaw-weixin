import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDeferred } from "../../test/helpers/deferred.js";
import { weixinMessageToMsgContext } from "../messaging/inbound.js";
import {
  buildWeixinInboundDedupeKey,
  commitWeixinInboundMessage,
  resetWeixinInboundDedupeForTests,
  tryClaimWeixinInboundMessage,
} from "../messaging/inbound-dedupe.js";

// Mock logger
vi.mock("../util/logger.js", () => ({
  logger: {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../auth/accounts.js", () => ({
  loadConfigBotAgent: vi.fn(),
  loadConfigRouteTag: vi.fn(),
}));

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

// Mock crypto for deterministic headers
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    default: {
      ...actual,
      randomBytes: vi.fn(() => ({
        readUInt32BE: () => 12345,
        toString: () => "deadbeef",
      })),
    },
  };
});

import { logger } from "../util/logger.js";
import {
  apiGetFetch,
  apiPostFetch,
  classifyFetchError,
  describeSendMessageFailure,
  getConfig,
  getUpdates,
  getUploadUrl,
  readPackageJsonFromDir,
  sanitizeBotAgent,
  sendMessage,
  sendTyping,
} from "./api.js";

function mockResponse(body: object | string, status = 200, ok = true): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok,
    status,
    text: () => Promise.resolve(text),
    headers: new Headers(),
  } as Response;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("HTTP error privacy", () => {
  it("does not propagate a GET response body in the thrown error", async () => {
    const secretBody = "private-response-body";
    mockFetch.mockResolvedValueOnce(mockResponse(secretBody, 500, false));

    const error = await apiGetFetch({
      baseUrl: "https://api.example.com",
      endpoint: "private",
      label: "privateGet",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("privateGet 500");
    expect((error as Error).message).not.toContain(secretBody);
  });

  it("does not propagate a POST response body in the thrown error", async () => {
    const secretBody = "private-response-body";
    mockFetch.mockResolvedValueOnce(mockResponse(secretBody, 403, false));

    const error = await apiPostFetch({
      baseUrl: "https://api.example.com",
      endpoint: "private",
      body: "{}",
      label: "privatePost",
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("privatePost 403");
    expect((error as Error).message).not.toContain(secretBody);
  });
});

describe.each([
  ["GET", apiGetFetch],
  ["POST", apiPostFetch],
] as const)("%s response deadlines", (_method, request) => {
  const params = {
    baseUrl: "https://api.example.com",
    endpoint: "test",
    label: "test",
    body: "{}",
  };

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses the original request deadline to abort a body after receiving headers", async () => {
    const headers = createDeferred<Response>();
    const body = createDeferred<string>();
    const response = new Response();
    const read = vi.spyOn(response, "text").mockReturnValue(body.promise);
    let signal: AbortSignal | null | undefined;
    mockFetch.mockImplementationOnce((_url, init: RequestInit) => {
      signal = init.signal;
      signal?.addEventListener("abort", () => body.reject(signal?.reason), { once: true });
      return headers.promise;
    });

    const result = request({ ...params, timeoutMs: 15 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    expect(signal?.aborted).toBe(false);
    expect(read).not.toHaveBeenCalled();

    headers.resolve(response);
    await vi.advanceTimersByTimeAsync(4);
    expect(read).toHaveBeenCalledOnce();
    expect(signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    body.resolve("{}");
    expect(signal?.aborted).toBe(true);
    expect(await result).toMatchObject({ name: "AbortError" });
  });

  it.each([15, undefined])("returns a complete body with timeout %s", async (timeoutMs) => {
    const body = createDeferred<string>();
    const response = new Response();
    vi.spyOn(response, "text").mockReturnValue(body.promise);
    mockFetch.mockResolvedValueOnce(response);

    const result = request({ ...params, timeoutMs });
    await vi.advanceTimersByTimeAsync(timeoutMs ? 10 : 20);
    body.resolve("{}");
    await expect(result).resolves.toBe("{}");
    const signal = mockFetch.mock.calls[0]?.[1].signal;
    await vi.advanceTimersByTimeAsync(15);
    expect(signal?.aborted).toBe(timeoutMs ? false : undefined);
  });

  it("reports a non-2xx status without waiting for or leaking a body cleanup failure", async () => {
    const cancelResult = createDeferred();
    const cancel = vi.fn(() => cancelResult.promise);
    const response = new Response(new ReadableStream({ cancel }), { status: 503 });
    const read = vi.spyOn(response, "text");
    mockFetch.mockResolvedValueOnce(response);

    const rejection = vi.fn();
    const result = request({ ...params, timeoutMs: 15 }).catch(rejection);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(rejection).toHaveBeenCalledExactlyOnceWith(new Error("test 503"));

    cancelResult.reject(new Error("private-cancel-detail"));
    await vi.advanceTimersByTimeAsync(0);
    await result;
    expect(logger.debug).toHaveBeenCalledWith("test: failed to discard response body: Error");
    expect(JSON.stringify(vi.mocked(logger.debug).mock.calls)).not.toContain("private-cancel-detail");
  });
});

describe("getUpdates", () => {
  it("returns parsed response on success", async () => {
    const resp = { ret: 0, msgs: [{ seq: 1 }], get_updates_buf: "buf" };
    mockFetch.mockResolvedValueOnce(mockResponse(resp));
    const result = await getUpdates({
      baseUrl: "https://api.example.com",
      get_updates_buf: "old-buf",
      token: "tok",
    });
    expect(result.ret).toBe(0);
    expect(result.msgs).toHaveLength(1);
    expect(mockFetch).toHaveBeenCalledOnce();
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toContain("ilink/bot/getupdates");
    expect(opts.method).toBe("POST");
  });

  it("keeps adjacent large transport IDs distinct through claims and MessageSid", async () => {
    mockFetch.mockResolvedValueOnce(
      mockResponse(`{"msgs":[
        {"from_user_id":"user-test","message_id":9007199254740992,"item_list":[{"type":1,"text_item":{"text":"same"}}]},
        {"from_user_id":"user-test","message_id":9007199254740993,"item_list":[{"type":1,"text_item":{"text":"same"}}]},
        {"from_user_id":"user-test","message_id":9007199254740992,"item_list":[{"type":1,"text_item":{"text":"same"}}]}
      ]}`),
    );
    resetWeixinInboundDedupeForTests({ persistent: false });
    try {
      const { msgs = [] } = await getUpdates({ baseUrl: "https://api.example.com" });
      expect(msgs.map((msg) => msg.message_id)).toEqual(["9007199254740992", "9007199254740993", "9007199254740992"]);
      const sids = msgs.map((msg) => weixinMessageToMsgContext(msg, "account-test").MessageSid);
      expect(sids).toEqual([
        "weixin:v1:account-test:user-test:mid:9007199254740992",
        "weixin:v1:account-test:user-test:mid:9007199254740993",
        "weixin:v1:account-test:user-test:mid:9007199254740992",
      ]);
      const options = { namespace: "account-test" };
      for (const sid of sids.slice(0, 2)) {
        expect(await tryClaimWeixinInboundMessage(sid, options)).toEqual({ kind: "claimed" });
        await commitWeixinInboundMessage(sid, options);
      }
      expect(await tryClaimWeixinInboundMessage(sids[2], options)).toEqual({ kind: "duplicate" });
      const otherSid = weixinMessageToMsgContext(msgs[0], "account-other").MessageSid;
      expect(otherSid).not.toBe(sids[0]);
      expect(await tryClaimWeixinInboundMessage(otherSid, { namespace: "account-other" })).toEqual({
        kind: "claimed",
      });
    } finally {
      resetWeixinInboundDedupeForTests({ persistent: false });
    }
  });

  it.each(["0", "-7", "42", "9007199254740991", "18446744073709551615"])(
    "preserves integer ID token %s as a string",
    async (id) => {
      mockFetch.mockResolvedValueOnce(mockResponse(`{"msgs":[{"message_id":${id}}]}`));
      const result = await getUpdates({ baseUrl: "https://api.example.com" });
      expect(result.msgs?.[0].message_id).toBe(id);
    },
  );

  it("preserves item IDs without rewriting escaped text or unrelated numeric fields", async () => {
    const raw = String.raw`{"ret":0,"longpolling_timeout_ms":35000,"msgs":[
      {"from_user_id":"user-test","seq":7,"create_time_ms":1700000000000,"message_type":1,
       "item_list":[{"type":1,"msg_id":9007199254740992,"is_completed":true,
       "text_item":{"text":"{\"message_id\":9007199254740993,\"msg_id\":42}\nquote: \" slash: \\"},
       "ref_msg":{"message_item":{"type":1,"msg_id":18446744073709551615}}}]},
      {"from_user_id":"user-test","item_list":[{"type":2,"msg_id":9007199254740993}]},
      {"from_user_id":"user-test","item_list":[{"type":2,"msg_id":"opaque-item-test"}]}
    ]}`;
    mockFetch.mockResolvedValueOnce(mockResponse(raw));
    const result = await getUpdates({ baseUrl: "https://api.example.com" });
    const expected = JSON.parse(raw);
    expected.msgs[0].item_list[0].msg_id = "9007199254740992";
    expected.msgs[0].item_list[0].ref_msg.message_item.msg_id = "18446744073709551615";
    expected.msgs[1].item_list[0].msg_id = "9007199254740993";
    expect(result).toEqual(expected);
    const msgs = result.msgs ?? [];
    const first = { ...msgs[0], seq: undefined };
    const firstKey = buildWeixinInboundDedupeKey("account-test", first);
    const secondKey = buildWeixinInboundDedupeKey("account-test", msgs[1]);
    expect(firstKey).toContain(":items:");
    expect(secondKey).toContain(":items:");
    expect(secondKey).not.toBe(firstKey);
    expect(weixinMessageToMsgContext(first, "account-test").MessageSid).toBe(firstKey);
  });

  it("does not promote non-integer ID tokens into exact string identities", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse('{"msgs":[{"message_id":1.5},{"message_id":1e30}]}'));
    const result = await getUpdates({ baseUrl: "https://api.example.com" });
    expect(result.msgs?.map((msg) => msg.message_id)).toEqual([1.5, 1e30]);
    for (const msg of result.msgs ?? []) {
      expect(buildWeixinInboundDedupeKey("account-test", msg)).toBeNull();
    }
  });

  it("fails explicitly when numeric IDs cannot be recovered from JSON source", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse('{"msgs":[{"message_id":9007199254740993}]}'));
    const parse = JSON.parse;
    const spy = vi
      .spyOn(JSON, "parse")
      .mockImplementationOnce((text, reviver) => parse(text, (key, value) => reviver?.(key, value, {})));
    try {
      await expect(getUpdates({ baseUrl: "https://api.example.com" })).rejects.toThrow(
        "getUpdates: JSON source context is required for numeric message IDs",
      );
    } finally {
      spy.mockRestore();
    }
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse("err", 500, false));
    await expect(getUpdates({ baseUrl: "https://api.example.com" })).rejects.toThrow("getUpdates 500");
  });

  it("returns empty response on abort/timeout", async () => {
    const abortErr = new Error("AbortError");
    abortErr.name = "AbortError";
    mockFetch.mockRejectedValueOnce(abortErr);
    const result = await getUpdates({
      baseUrl: "https://api.example.com",
      get_updates_buf: "buf",
      timeoutMs: 100,
    });
    expect(result.ret).toBe(0);
    expect(result.get_updates_buf).toBe("buf");
  });

  it("re-throws non-abort errors", async () => {
    mockFetch.mockRejectedValueOnce(new Error("network error"));
    await expect(getUpdates({ baseUrl: "https://api.example.com" })).rejects.toThrow("network error");
  });

  it("adds trailing slash to baseUrl", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ ret: 0 }));
    await getUpdates({ baseUrl: "https://api.example.com" });
    const [url] = mockFetch.mock.calls[0];
    expect(url).toContain("https://api.example.com/ilink/bot/getupdates");
  });

  it("forwards external abortSignal to the underlying fetch", async () => {
    let receivedSignal: AbortSignal | undefined;
    mockFetch.mockImplementationOnce((_url: string, opts: RequestInit) => {
      receivedSignal = opts.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        opts.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });

    const external = new AbortController();
    const pending = getUpdates({
      baseUrl: "https://api.example.com",
      get_updates_buf: "resume-buf",
      timeoutMs: 60_000,
      abortSignal: external.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    external.abort();
    const result = await pending;

    expect(receivedSignal).toBeDefined();
    expect(result.ret).toBe(0);
    expect(result.get_updates_buf).toBe("resume-buf");
  });

  it("aborts immediately when external signal is already aborted", async () => {
    let receivedSignal: AbortSignal | undefined;
    mockFetch.mockImplementationOnce((_url: string, opts: RequestInit) => {
      receivedSignal = opts.signal as AbortSignal;
      const err = new Error("aborted");
      err.name = "AbortError";
      return Promise.reject(err);
    });

    const external = new AbortController();
    external.abort();
    const result = await getUpdates({
      baseUrl: "https://api.example.com",
      abortSignal: external.signal,
    });

    expect(receivedSignal?.aborted).toBe(true);
    expect(result.ret).toBe(0);
  });
});

describe("getUploadUrl", () => {
  it("returns parsed response on success", async () => {
    const resp = { upload_param: "param", thumb_upload_param: "tparam" };
    mockFetch.mockResolvedValueOnce(mockResponse(resp));
    const result = await getUploadUrl({
      baseUrl: "https://api.example.com/",
      filekey: "fk",
      media_type: 1,
      to_user_id: "user1",
      rawsize: 100,
      rawfilemd5: "md5",
      filesize: 112,
    });
    expect(result.upload_param).toBe("param");
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse("fail", 400, false));
    await expect(getUploadUrl({ baseUrl: "https://api.example.com/" })).rejects.toThrow("getUploadUrl 400");
  });
});

describe("sendMessage", () => {
  it.each(["", " \t\r\n"])("rejects a blank HTTP 200 response %j with a diagnostic code", async (body) => {
    mockFetch.mockResolvedValueOnce(new Response(body));

    await expect(sendMessage({ baseUrl: "https://api.example.com/", body: { msg: {} } })).rejects.toMatchObject({
      message: expect.stringContaining("empty response body"),
      code: "WEIXIN_SEND_EMPTY_RESPONSE",
    });
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("preserves the parse error for nonempty malformed JSON", async () => {
    mockFetch.mockResolvedValueOnce(new Response("{"));
    await expect(sendMessage({ baseUrl: "https://api.example.com/", body: { msg: {} } })).rejects.toBeInstanceOf(
      SyntaxError,
    );
  });

  it.each([{}, { ret: 0 }, { errcode: 0 }, { ret: 0, errcode: 0 }])(
    "succeeds on an HTTP 200 success envelope %j",
    async (response) => {
      mockFetch.mockResolvedValueOnce(mockResponse(response));
      await expect(
        sendMessage({ baseUrl: "https://api.example.com/", body: { msg: { to_user_id: "u" } } }),
      ).resolves.toBeUndefined();
      expect(mockFetch).toHaveBeenCalledOnce();
    },
  );

  it.each([{ errcode: -14 }, { ret: 0, errcode: -14 }, { errcode: 7 }])(
    "rejects an HTTP 200 failure envelope %j without exposing server detail",
    async (response) => {
      const privateDetail = "synthetic-private-server-detail";
      mockFetch.mockResolvedValueOnce(mockResponse({ ...response, errmsg: privateDetail }));
      await expect(
        sendMessage({
          baseUrl: "https://api.example.com/",
          body: { msg: { to_user_id: "user-1", context_token: "synthetic-context-token" } },
        }),
      ).rejects.toEqual(new Error(`sendMessage errcode=${response.errcode}`));
      expect(mockFetch).toHaveBeenCalledOnce();
      expect(JSON.stringify(vi.mocked(logger.debug).mock.calls)).not.toContain(privateDetail);
      expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain(privateDetail);
    },
  );

  it.each([
    { ret: -2, errcode: 0 },
    { ret: -2, errcode: -14 },
    { ret: 2, errcode: -14 },
  ])("preserves the existing ret error for %j", async (response) => {
    mockFetch.mockResolvedValueOnce(mockResponse({ ...response, errmsg: "rate limited" }));
    await expect(
      sendMessage({ baseUrl: "https://api.example.com/", body: { msg: { to_user_id: "u" } } }),
    ).rejects.toEqual(new Error(`sendMessage ret=${response.ret} errmsg=rate limited`));
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("preserves the HTTP error for a blank non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(new Response("", { status: 403 }));
    await expect(sendMessage({ baseUrl: "https://api.example.com/", body: { msg: {} } })).rejects.toThrow(
      "sendMessage 403",
    );
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it("propagates the original network error without retrying", async () => {
    const error = new TypeError("synthetic network failure");
    mockFetch.mockRejectedValueOnce(error);
    await expect(sendMessage({ baseUrl: "https://api.example.com/", body: { msg: {} } })).rejects.toBe(error);
    expect(mockFetch).toHaveBeenCalledOnce();
  });

  it.each([{ ret: -2 }, { ret: -2, errcode: -14 }])(
    "preserves the empty errmsg context hint for %j",
    async (response) => {
      mockFetch.mockResolvedValueOnce(mockResponse({ ...response, errmsg: "" }));
      await expect(
        sendMessage({
          baseUrl: "https://api.example.com/",
          body: { msg: { to_user_id: "u", context_token: "tok" } },
        }),
      ).rejects.toThrow(/ret=-2.*context_token.*expired/);
    },
  );

  it("explains the missing context_token when none was sent", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ ret: -2 }));
    await expect(
      sendMessage({ baseUrl: "https://api.example.com/", body: { msg: { to_user_id: "u" } } }),
    ).rejects.toThrow(/agent-initiated outbound requires one/);
  });
});

describe("describeSendMessageFailure", () => {
  it("passes through a non-empty server errmsg", () => {
    expect(describeSendMessageFailure({ ret: -2, errmsg: "rate limited" }, { msg: {} })).toBe(
      "sendMessage ret=-2 errmsg=rate limited",
    );
  });

  it("flags a likely expired context_token when one was present", () => {
    const msg = describeSendMessageFailure({ ret: -2, errmsg: "" }, { msg: { context_token: "tok" } });
    expect(msg).toContain("ret=-2");
    expect(msg).toContain("expired");
  });

  it("flags a missing context_token when none was present", () => {
    const msg = describeSendMessageFailure({ ret: -2 }, { msg: {} });
    expect(msg).toContain("agent-initiated outbound requires one");
  });
});

describe("getConfig", () => {
  it("returns parsed response", async () => {
    const resp = { ret: 0, typing_ticket: "ticket" };
    mockFetch.mockResolvedValueOnce(mockResponse(resp));
    const result = await getConfig({
      baseUrl: "https://api.example.com/",
      ilinkUserId: "user1",
    });
    expect(result.typing_ticket).toBe("ticket");
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse("fail", 500, false));
    await expect(getConfig({ baseUrl: "https://api.example.com/", ilinkUserId: "u" })).rejects.toThrow("getConfig 500");
  });
});

describe("sendTyping", () => {
  it("succeeds on ok response", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse({ ret: 0 }));
    await expect(
      sendTyping({
        baseUrl: "https://api.example.com/",
        body: { ilink_user_id: "u", typing_ticket: "t", status: 1 },
      }),
    ).resolves.toBeUndefined();
  });

  it("throws on non-ok response", async () => {
    mockFetch.mockResolvedValueOnce(mockResponse("err", 500, false));
    await expect(sendTyping({ baseUrl: "https://api.example.com/", body: {} })).rejects.toThrow("sendTyping 500");
  });
});

describe("sanitizeBotAgent", () => {
  it("returns default when input is empty / undefined / whitespace", () => {
    expect(sanitizeBotAgent(undefined)).toBe("OpenClaw");
    expect(sanitizeBotAgent("")).toBe("OpenClaw");
    expect(sanitizeBotAgent("   ")).toBe("OpenClaw");
    expect(sanitizeBotAgent("\t\n")).toBe("OpenClaw");
  });

  it("passes through a single valid product", () => {
    expect(sanitizeBotAgent("MyBot/1.2.0")).toBe("MyBot/1.2.0");
  });

  it("passes through multiple space-separated products", () => {
    expect(sanitizeBotAgent("MyBot/1.2.0 LangChain/0.3.5")).toBe("MyBot/1.2.0 LangChain/0.3.5");
  });

  it("preserves a (comment) attached to a product", () => {
    expect(sanitizeBotAgent("MyBot/1.2.0 (region=cn;env=prod)")).toBe("MyBot/1.2.0 (region=cn;env=prod)");
  });

  it("supports multi-word comments", () => {
    expect(sanitizeBotAgent("MyBot/1.2.0 (built on linux)")).toBe("MyBot/1.2.0 (built on linux)");
  });

  it("accepts semver pre-release and build metadata", () => {
    expect(sanitizeBotAgent("MyBot/1.2.0-rc.1+build.5")).toBe("MyBot/1.2.0-rc.1+build.5");
  });

  it("drops tokens that fail to parse, keeps valid ones", () => {
    // "My Bot" splits into "My" and "Bot" — neither matches Name/Version, both dropped.
    // The trailing valid product is kept.
    expect(sanitizeBotAgent("My Bot ValidApp/1.0")).toBe("ValidApp/1.0");
  });

  it("falls back to default when all tokens are invalid", () => {
    expect(sanitizeBotAgent("garbage no slashes here")).toBe("OpenClaw");
  });

  it("drops non-ASCII characters by failing the token regex", () => {
    // "中文/1.0" contains non-ASCII chars in name → token rejected.
    expect(sanitizeBotAgent("中文/1.0")).toBe("OpenClaw");
    // Mixed: invalid token dropped, valid kept.
    expect(sanitizeBotAgent("中文/1.0 MyBot/1.2.0")).toBe("MyBot/1.2.0");
  });

  it("rejects tokens with too-long name or version", () => {
    const longName = "a".repeat(33);
    expect(sanitizeBotAgent(`${longName}/1.0`)).toBe("OpenClaw");
    const longVersion = "1".repeat(33);
    expect(sanitizeBotAgent(`MyBot/${longVersion}`)).toBe("OpenClaw");
  });

  it("orphan or malformed comment is dropped without breaking siblings", () => {
    // Standalone "(foo)" without a preceding product is dropped.
    expect(sanitizeBotAgent("(orphan) MyBot/1.0")).toBe("MyBot/1.0");
    // "(comment)" with non-ASCII inside is dropped, product kept.
    expect(sanitizeBotAgent("MyBot/1.0 (中文)")).toBe("MyBot/1.0");
  });

  it("truncates by dropping trailing tokens to stay within 256 bytes", () => {
    const product = "App/1.0"; // 7 bytes
    // Build a string longer than 256 bytes.
    const tokens = Array.from({ length: 50 }, (_, i) => `App${i}/1.0`);
    const input = tokens.join(" ");
    const result = sanitizeBotAgent(input);
    expect(result.length).toBeLessThanOrEqual(256);
    // Should still contain at least the first product.
    expect(result.startsWith("App0/1.0")).toBe(true);
    // Truncation point is per-token (no half tokens).
    expect(result.split(" ").every((t) => /^App\d+\/1\.0$/.test(t))).toBe(true);
    // Suppress unused var warning.
    expect(product).toBe("App/1.0");
  });

  it("never returns empty string", () => {
    expect(sanitizeBotAgent("")).not.toBe("");
    expect(sanitizeBotAgent("garbage")).not.toBe("");
  });
});

describe("readPackageJsonFromDir", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-weixin-pkg-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function writePkg(dir: string, contents: object) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(contents), "utf-8");
  }

  it("finds package.json from compiled layout (dist/src/api/)", () => {
    // Reproduces the publish-time layout: source compiles to dist/src/...
    writePkg(tmpRoot, {
      name: "openclaw-weixin",
      version: "2.4.2",
      ilink_appid: "bot",
    });
    const startDir = path.join(tmpRoot, "dist", "src", "api");
    fs.mkdirSync(startDir, { recursive: true });

    const result = readPackageJsonFromDir(startDir);
    expect(result.ilink_appid).toBe("bot");
    expect(result.version).toBe("2.4.2");
    expect(result.name).toBe("openclaw-weixin");
  });

  it("finds package.json from dev layout (src/api/)", () => {
    writePkg(tmpRoot, {
      name: "@tencent/openclaw-weixin",
      version: "2.4.2",
      ilink_appid: "bot",
    });
    const startDir = path.join(tmpRoot, "src", "api");
    fs.mkdirSync(startDir, { recursive: true });

    const result = readPackageJsonFromDir(startDir);
    expect(result.ilink_appid).toBe("bot");
  });

  it("skips unrelated package.json on the way up (e.g. nested node_modules dep)", () => {
    // Outer plugin package.
    writePkg(tmpRoot, {
      name: "@tencent-weixin/openclaw-weixin",
      version: "2.4.2",
      ilink_appid: "bot",
    });
    // A transitive dep with its own package.json sitting between us and the
    // plugin root — must NOT shadow the plugin's package.json.
    const depDir = path.join(tmpRoot, "dist", "node_modules", "some-dep");
    writePkg(depDir, { name: "some-dep", version: "9.9.9" });
    const startDir = path.join(depDir, "lib");
    fs.mkdirSync(startDir, { recursive: true });

    const result = readPackageJsonFromDir(startDir);
    expect(result.name).toBe("@tencent-weixin/openclaw-weixin");
    expect(result.ilink_appid).toBe("bot");
  });

  it("returns empty object when no matching package.json exists", () => {
    const startDir = path.join(tmpRoot, "nowhere", "deep");
    fs.mkdirSync(startDir, { recursive: true });

    const result = readPackageJsonFromDir(startDir);
    expect(result).toEqual({});
  });

  it("tolerates malformed package.json and keeps walking", () => {
    // Drop a broken package.json closer to startDir; valid one further up.
    const brokenDir = path.join(tmpRoot, "dist");
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, "package.json"), "{not-json", "utf-8");
    writePkg(tmpRoot, {
      name: "@tencent-weixin/openclaw-weixin",
      version: "2.4.2",
      ilink_appid: "bot",
    });
    const startDir = path.join(brokenDir, "src", "api");
    fs.mkdirSync(startDir, { recursive: true });

    const result = readPackageJsonFromDir(startDir);
    expect(result.ilink_appid).toBe("bot");
  });
});

describe("classifyFetchError", () => {
  it("classifies DNS resolution errors (ENOTFOUND)", () => {
    const err = Object.assign(new Error("fetch failed"), {
      cause: { code: "ENOTFOUND" },
    });
    expect(classifyFetchError(err)).toEqual({
      type: "dns",
      description: "DNS resolution failed, check DNS configuration",
      code: "ENOTFOUND",
    });
  });

  it("classifies EAI_AGAIN as dns", () => {
    const err = Object.assign(new Error("fetch failed"), {
      cause: { code: "EAI_AGAIN" },
    });
    const result = classifyFetchError(err);
    expect(result.type).toBe("dns");
    expect(result.code).toBe("EAI_AGAIN");
  });

  it("classifies getaddrinfo in message as dns", () => {
    const err = new Error("getaddrinfo ENOTFOUND example.com");
    const result = classifyFetchError(err);
    expect(result.type).toBe("dns");
    expect(result.code).toBeUndefined();
  });

  it("classifies TCP connection refused", () => {
    const err = Object.assign(new Error("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });
    expect(classifyFetchError(err)).toEqual({
      type: "tcp",
      description: "TCP connection refused",
      code: "ECONNREFUSED",
    });
  });

  it("classifies TCP timeout / unreachable codes", () => {
    for (const code of ["ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH"]) {
      const err = Object.assign(new Error("fetch failed"), {
        cause: { code },
      });
      const result = classifyFetchError(err);
      expect(result.type).toBe("tcp");
      expect(result.description).toBe("TCP connection timeout or unreachable");
      expect(result.code).toBe(code);
    }
  });

  it("classifies UND_ERR_CONNECT_TIMEOUT as tcp", () => {
    const err = Object.assign(new Error("fetch failed"), {
      cause: "UND_ERR_CONNECT_TIMEOUT",
    });
    const result = classifyFetchError(err);
    expect(result.type).toBe("tcp");
    expect(result.code).toBe("UND_ERR_CONNECT_TIMEOUT");
  });

  it("classifies TLS handshake errors", () => {
    for (const cause of ["UND_ERR_SOCKET", "ERR_SSL_PROTOCOL_ERROR", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
      const err = Object.assign(new Error("fetch failed"), { cause });
      const result = classifyFetchError(err);
      expect(result.type).toBe("tls");
      expect(result.code).toBe(cause);
    }
  });

  it("classifies AbortError as timeout", () => {
    const err = new Error("The operation was aborted");
    err.name = "AbortError";
    expect(classifyFetchError(err)).toEqual({
      type: "timeout",
      description: "request timeout",
    });
  });

  it("returns unknown for unrecognized errors", () => {
    const err = new Error("something unexpected");
    expect(classifyFetchError(err)).toEqual({
      type: "unknown",
      description: "network request failed",
    });
  });

  it("returns unknown when error metadata inspection throws", () => {
    const expected = {
      type: "unknown",
      description: "network request failed",
    };
    const throwingName = new Error("sensitive");
    Object.defineProperty(throwingName, "name", {
      get() {
        throw new Error("sensitive name getter");
      },
    });
    const throwingCause = new Error("sensitive");
    Object.defineProperty(throwingCause, "cause", {
      get() {
        throw new Error("sensitive cause getter");
      },
    });
    const throwingProxy = new Proxy(new Error("sensitive"), {
      get(_target, property) {
        if (property === "cause") {
          return new Proxy(
            {},
            {
              has() {
                throw new Error("sensitive proxy trap");
              },
            },
          );
        }
        return Reflect.get(_target, property);
      },
    });

    expect(classifyFetchError(throwingName)).toEqual(expected);
    expect(classifyFetchError(throwingCause)).toEqual(expected);
    expect(classifyFetchError(throwingProxy)).toEqual(expected);
  });

  it("reads cause from err.cause when available", () => {
    const err = Object.assign(new Error("fetch failed"), {
      cause: "ETIMEDOUT",
    });
    const result = classifyFetchError(err);
    expect(result.type).toBe("tcp");
    expect(result.code).toBe("ETIMEDOUT");
  });
});
