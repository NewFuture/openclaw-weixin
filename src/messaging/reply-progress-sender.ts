import type { WeixinApiOptions } from "../api/api.js";
import type { MessageItem } from "../api/types.js";
import { MessageItemType } from "../api/types.js";
import { logger } from "../util/logger.js";
import { redactError, redactToken } from "../util/redact.js";

import { sendMessageItemWeixin } from "./send.js";

export type WeixinReplyProgressSenderDeps = {
  runId: string;
  to: string;
  accountId: string;
  opts: WeixinApiOptions & {
    contextToken?: string;
    runId?: string;
  };
};

type ToolItemEventPayload = {
  itemId?: string;
  kind?: string;
  title?: string;
  name?: string;
  phase?: string;
  status?: string;
};

function normalizeToolStatus(status?: string): string {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  if (status === "blocked") return "blocked";
  return "unknown";
}

const MAX_CONSECUTIVE_SEND_FAILURES = 3;

export class WeixinReplyProgressSender {
  readonly runId: string;

  private readonly to: string;
  private readonly accountId: string;
  private readonly opts: WeixinReplyProgressSenderDeps["opts"];
  private finalized = false;
  private consecutiveSendFailures = 0;
  private sendChain: Promise<void> = Promise.resolve();

  constructor(deps: WeixinReplyProgressSenderDeps) {
    this.runId = deps.runId;
    this.to = deps.to;
    this.accountId = deps.accountId;
    this.opts = { ...deps.opts, runId: deps.runId };
  }

  get replyOptions() {
    return {
      runId: this.runId,
      onItemEvent: (payload: ToolItemEventPayload) => this.handleToolItemEvent(payload),
    };
  }

  private enqueueMessage(item: MessageItem, label: string): void {
    this.sendChain = this.sendChain
      .then(async () => {
        if (this.consecutiveSendFailures >= MAX_CONSECUTIVE_SEND_FAILURES) return;
        await sendMessageItemWeixin({
          to: this.to,
          item,
          opts: this.opts,
          label,
        });
        this.consecutiveSendFailures = 0;
      })
      .catch((err) => {
        this.consecutiveSendFailures += 1;
        logger.warn(
          `${label}: failed to=${redactToken(this.to)} account=${redactToken(this.accountId)} runId=${this.runId} err=${redactError(err)}`,
        );
        if (this.consecutiveSendFailures === MAX_CONSECUTIVE_SEND_FAILURES) {
          logger.warn(
            `tool progress disabled for this run after ${this.consecutiveSendFailures} consecutive send failures`,
          );
        }
      });
  }

  private handleToolItemEvent(payload: ToolItemEventPayload): void {
    if (this.finalized || this.consecutiveSendFailures >= MAX_CONSECUTIVE_SEND_FAILURES) return;
    if (payload.kind !== "tool") return;
    if (payload.phase !== "start" && payload.phase !== "end") return;

    const now = Date.now();
    const toolName = payload.name?.trim() || payload.title?.trim() || "tool";
    const toolCallId = payload.itemId?.trim() || undefined;

    if (payload.phase === "start") {
      this.enqueueMessage(
        {
          type: MessageItemType.TOOL_CALL_START,
          create_time_ms: now,
          is_completed: false,
          tool_call_start_item: {
            tool_name: toolName,
            tool_call_id: toolCallId,
          },
        },
        "sendToolCallStartMessage",
      );
      return;
    }

    this.enqueueMessage(
      {
        type: MessageItemType.TOOL_CALL_RESULT,
        create_time_ms: now,
        is_completed: true,
        tool_call_result_item: {
          tool_name: toolName,
          tool_call_id: toolCallId,
          status: normalizeToolStatus(payload.status),
        },
      },
      "sendToolCallResultMessage",
    );
  }

  async finalize(): Promise<void> {
    if (this.finalized) return;
    this.finalized = true;
    try {
      await this.sendChain;
    } catch (err) {
      logger.warn(`WeixinReplyProgressSender.finalize: send drain failed runId=${this.runId} err=${redactError(err)}`);
    }
  }
}
