import { setImmediate as nextTurn } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDeferred } from "../../test/helpers/deferred.js";

const { mockLoggerError, mockLoggerWarn, mockSendMessageItemWeixin } = vi.hoisted(() => ({
  mockLoggerError: vi.fn(),
  mockLoggerWarn: vi.fn(),
  mockSendMessageItemWeixin: vi.fn(),
}));

vi.mock("../util/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    error: mockLoggerError,
    warn: mockLoggerWarn,
  },
}));

vi.mock("../auth/accounts.js", () => ({
  loadConfigBotAgent: vi.fn(),
  loadConfigRouteTag: vi.fn(),
}));

vi.mock("./send.js", () => ({
  sendMessageItemWeixin: mockSendMessageItemWeixin,
}));

import { type MessageItem, MessageItemType } from "../api/types.js";

import { WeixinReplyProgressSender } from "./reply-progress-sender.js";

const opts = { baseUrl: "https://api.example.test", token: "synthetic-auth", contextToken: "synthetic-context" };
const to = "synthetic-recipient";
const accountId = "synthetic-account";

function createSender(runId = "run-1") {
  return new WeixinReplyProgressSender({ runId, to, accountId, opts });
}

function emitToolEvent(sender: WeixinReplyProgressSender, index: number) {
  sender.replyOptions.onItemEvent({
    itemId: `tool-${index}`,
    kind: "tool",
    name: "synthetic-tool",
    phase: index % 2 === 0 ? "start" : "end",
  });
}

describe("WeixinReplyProgressSender", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSendMessageItemWeixin.mockReset();
    mockSendMessageItemWeixin.mockResolvedValue({ messageId: "msg-1" });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sends tool start and result messages from item lifecycle events", async () => {
    const sender = new WeixinReplyProgressSender({
      runId: "run-1",
      to: "user-1",
      accountId: "account-1",
      opts: { baseUrl: "https://api.example.com", contextToken: "ctx-1" },
    });

    vi.spyOn(Date, "now").mockReturnValueOnce(1700000000000).mockReturnValueOnce(1700000000100);

    const startEvent = {
      itemId: "tool:call-1",
      kind: "tool",
      name: "read",
      phase: "start",
      status: "running",
      summary: "should not be sent",
      progressText: "should not be sent",
    };
    const endEvent = {
      itemId: "tool:call-1",
      kind: "tool",
      name: "read",
      phase: "end",
      status: "completed",
      summary: "should not be sent",
    };
    sender.replyOptions.onItemEvent(startEvent);
    sender.replyOptions.onItemEvent(endEvent);

    await sender.finalize();

    expect(mockSendMessageItemWeixin).toHaveBeenCalledTimes(2);
    expect(mockSendMessageItemWeixin.mock.calls[0][0].item).toEqual({
      type: MessageItemType.TOOL_CALL_START,
      create_time_ms: 1700000000000,
      is_completed: false,
      tool_call_start_item: {
        tool_name: "read",
        tool_call_id: "tool:call-1",
      },
    });
    expect(mockSendMessageItemWeixin.mock.calls[1][0].item).toEqual({
      type: MessageItemType.TOOL_CALL_RESULT,
      create_time_ms: 1700000000100,
      is_completed: true,
      tool_call_result_item: {
        tool_name: "read",
        tool_call_id: "tool:call-1",
        status: "completed",
      },
    });
    expect(mockSendMessageItemWeixin.mock.calls[0][0].opts.runId).toBe("run-1");
  });

  it("normalizes non-completed tool end statuses", async () => {
    const sender = new WeixinReplyProgressSender({
      runId: "run-1",
      to: "user-1",
      accountId: "account-1",
      opts: { baseUrl: "https://api.example.com" },
    });

    vi.spyOn(Date, "now").mockReturnValue(1700000000000);

    sender.replyOptions.onItemEvent({
      itemId: "tool:call-2",
      kind: "tool",
      title: "unknown tool",
      phase: "end",
      status: "failed",
    });

    await sender.finalize();

    expect(mockSendMessageItemWeixin).toHaveBeenCalledOnce();
    expect(mockSendMessageItemWeixin.mock.calls[0][0].item).toMatchObject({
      type: MessageItemType.TOOL_CALL_RESULT,
      tool_call_result_item: {
        tool_name: "unknown tool",
        tool_call_id: "tool:call-2",
        status: "failed",
      },
    });
  });

  it("uses fallback metadata and normalizes blocked and unknown statuses", async () => {
    const sender = new WeixinReplyProgressSender({
      runId: "run-1",
      to: "user-1",
      accountId: "account-1",
      opts: { baseUrl: "https://api.example.com" },
    });

    sender.replyOptions.onItemEvent({
      kind: "tool",
      phase: "end",
      status: "blocked",
    });
    sender.replyOptions.onItemEvent({
      kind: "tool",
      name: " ",
      title: " ",
      phase: "end",
    });

    await sender.finalize();

    expect(mockSendMessageItemWeixin).toHaveBeenCalledTimes(2);
    expect(mockSendMessageItemWeixin.mock.calls[0][0].item).toMatchObject({
      tool_call_result_item: {
        tool_name: "tool",
        tool_call_id: undefined,
        status: "blocked",
      },
    });
    expect(mockSendMessageItemWeixin.mock.calls[1][0].item).toMatchObject({
      tool_call_result_item: {
        tool_name: "tool",
        tool_call_id: undefined,
        status: "unknown",
      },
    });
  });

  it("ignores unrelated item events", async () => {
    const sender = new WeixinReplyProgressSender({
      runId: "run-1",
      to: "user-1",
      accountId: "account-1",
      opts: { baseUrl: "https://api.example.com" },
    });

    sender.replyOptions.onItemEvent({ kind: "message", phase: "start" });
    sender.replyOptions.onItemEvent({ kind: "tool", phase: "update" });

    await sender.finalize();

    expect(mockSendMessageItemWeixin).not.toHaveBeenCalled();
  });

  it.each([
    { body: "", attempts: 3 },
    { body: '{"ret":0}', attempts: 10 },
  ])("drains a queued burst with $attempts actual requests", async ({ body, attempts }) => {
    const first = createDeferred<Response>();
    const started = createDeferred();
    const transport = vi.fn<typeof fetch>(async () => new Response(body));
    transport.mockImplementationOnce(() => {
      started.resolve();
      return first.promise;
    });
    vi.stubGlobal("fetch", transport);
    const { sendMessageItemWeixin } = await vi.importActual<typeof import("./send.js")>("./send.js");
    mockSendMessageItemWeixin.mockImplementation(sendMessageItemWeixin);

    const sender = createSender();
    for (let index = 0; index < 10; index++) emitToolEvent(sender, index);
    await started.promise;
    expect(transport).toHaveBeenCalledOnce();
    const drained = sender.finalize();
    emitToolEvent(sender, 10);
    first.resolve(new Response(body));
    await drained;

    expect(transport).toHaveBeenCalledTimes(attempts);
    const itemIds = transport.mock.calls.map(([, init]) => {
      const item: MessageItem = JSON.parse(String(init?.body)).msg.item_list[0];
      return item.tool_call_start_item?.tool_call_id ?? item.tool_call_result_item?.tool_call_id;
    });
    expect(itemIds).toEqual(Array.from({ length: attempts }, (_, index) => `tool-${index}`));
    const warnings = mockLoggerWarn.mock.calls.flat();
    expect(warnings.filter((message) => message.includes("tool progress disabled"))).toHaveLength(body ? 0 : 1);
    expect(mockLoggerError).toHaveBeenCalledTimes(body ? 0 : 3);
    if (!body) {
      expect(mockLoggerError).toHaveBeenCalledWith(expect.stringContaining("code=WEIXIN_SEND_EMPTY_RESPONSE"));
      expect(mockLoggerWarn).toHaveBeenCalledWith(expect.stringContaining("code=WEIXIN_SEND_EMPTY_RESPONSE"));
      const diagnostics = JSON.stringify([mockLoggerError.mock.calls, mockLoggerWarn.mock.calls]);
      for (const value of [opts.token, opts.contextToken, to, accountId, "synthetic-tool"]) {
        expect(diagnostics).not.toContain(value);
      }
    }
  });

  it("resets the streak after each tool success and only disables the affected active run", async () => {
    const outcomes = [false, false, true, false, false, true, false, false, false];
    for (const success of outcomes) {
      if (success) mockSendMessageItemWeixin.mockResolvedValueOnce({ messageId: "msg-1" });
      else mockSendMessageItemWeixin.mockRejectedValueOnce(new Error("synthetic send failure"));
    }
    const sender = createSender();
    for (let index = 0; index < outcomes.length; index++) emitToolEvent(sender, index);
    await nextTurn();

    expect(mockSendMessageItemWeixin).toHaveBeenCalledTimes(9);
    expect(mockLoggerWarn).toHaveBeenCalledWith(expect.stringContaining("tool progress disabled"));
    const lateEvent = {
      get kind() {
        return "tool";
      },
      phase: "start",
    };
    const readKind = vi.spyOn(lateEvent, "kind", "get");
    sender.replyOptions.onItemEvent(lateEvent);
    expect(readKind).not.toHaveBeenCalled();
    const next = createSender("run-2");
    emitToolEvent(next, 0);
    await next.finalize();
    await sender.finalize();

    expect(mockSendMessageItemWeixin).toHaveBeenCalledTimes(10);
    expect(mockSendMessageItemWeixin).toHaveBeenLastCalledWith(
      expect.objectContaining({ opts: expect.objectContaining({ runId: "run-2" }) }),
    );
  });

  it("logs send failures and ignores events after finalization", async () => {
    mockSendMessageItemWeixin.mockRejectedValueOnce(new Error("send failed"));
    const sender = new WeixinReplyProgressSender({
      runId: "run-1",
      to: "user-1",
      accountId: "account-1",
      opts: { baseUrl: "https://api.example.com" },
    });

    sender.replyOptions.onItemEvent({
      kind: "tool",
      name: "read",
      phase: "start",
    });
    await sender.finalize();
    sender.replyOptions.onItemEvent({
      kind: "tool",
      name: "write",
      phase: "start",
    });
    await sender.finalize();

    expect(mockLoggerWarn).toHaveBeenCalledWith(expect.stringContaining("sendToolCallStartMessage: failed"));
    expect(mockSendMessageItemWeixin).toHaveBeenCalledOnce();
  });
});
