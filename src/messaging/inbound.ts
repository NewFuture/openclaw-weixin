import fs from "node:fs";
import path from "node:path";
import type { MessageItem, WeixinMessage } from "../api/types.js";
import { MessageItemType } from "../api/types.js";
import { deriveRawAccountId } from "../auth/accounts.js";
import { writeJsonFileAtomic } from "../storage/atomic-json.js";
import { resolveStateDir } from "../storage/state-dir.js";
import { logger } from "../util/logger.js";
import { generateId } from "../util/random.js";
import { redactError } from "../util/redact.js";
import { buildWeixinInboundDedupeKey } from "./inbound-dedupe.js";

// ---------------------------------------------------------------------------
// Context token store (in-process cache + disk persistence)
// ---------------------------------------------------------------------------

/**
 * contextToken is issued per-message by the Weixin getupdates API and must
 * be echoed verbatim in every outbound send. The in-memory map is the primary
 * lookup; a disk-backed file per account ensures tokens survive gateway restarts.
 */
const contextTokenStore = new Map<string, string>();
const failedContextTokenClears = new Set<string>();
const unpersistedContextTokenKeys = new Map<string, Set<string>>();

function contextTokenKey(accountId: string, userId: string): string {
  // OpenClaw lowercases peer IDs before outbound lookup, while getUpdates can
  // supply the same ID with mixed case.
  return `${accountId}:${userId.toLowerCase()}`;
}

// ---------------------------------------------------------------------------
// Disk persistence helpers
// ---------------------------------------------------------------------------

function resolveContextTokenFilePath(accountId: string): string {
  return path.join(resolveStateDir(), "openclaw-weixin", "accounts", `${accountId}.context-tokens.json`);
}

function formatContextTokenStoreError(err: unknown): string {
  return `${redactError(err)} at <state-file>`;
}

function isMissingContextTokenFile(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT";
}

/** Persist all context tokens for a given account to disk. */
function persistContextTokens(accountId: string, updatedKey: string): void {
  const prefix = `${accountId}:`;
  const tokens: Record<string, string> = {};
  for (const [k, v] of contextTokenStore) {
    if (k.startsWith(prefix)) {
      tokens[k.slice(prefix.length)] = v;
    }
  }
  try {
    writeJsonFileAtomic(resolveContextTokenFilePath(accountId), tokens, 0);
    failedContextTokenClears.delete(accountId);
    unpersistedContextTokenKeys.delete(accountId);
  } catch (err) {
    const keys = unpersistedContextTokenKeys.get(accountId) ?? new Set<string>();
    keys.add(updatedKey);
    unpersistedContextTokenKeys.set(accountId, keys);
    logger.warn(`persistContextTokens: failed to write account-scoped state: ${formatContextTokenStoreError(err)}`);
  }
}

/**
 * Restore persisted context tokens for an account into the in-memory map.
 * Called during gateway startAccount, including hot reloads.
 */
export function restoreContextTokens(accountId: string): void {
  if (failedContextTokenClears.has(accountId)) return;
  try {
    const { tokens, invalidRecords } = readContextTokens(accountId);
    if (invalidRecords > 0) logger.warn(`restoreContextTokens: skipped invalidRecords=${invalidRecords}`);
    const unpersisted = unpersistedContextTokenKeys.get(accountId);
    let count = 0;
    for (const [userId, token] of tokens) {
      const key = contextTokenKey(accountId, userId);
      if (unpersisted?.has(key)) continue;
      contextTokenStore.set(key, token);
      count++;
    }
    if (count > 0) logger.info(`restoreContextTokens: restored ${count} account-scoped tokens`);
  } catch (err) {
    logger.warn(`restoreContextTokens: failed to read account-scoped state: ${formatContextTokenStoreError(err)}`);
  }
}

function readContextTokens(accountId: string): { tokens: Map<string, string>; invalidRecords: number } {
  const snapshot = { tokens: new Map<string, string>(), invalidRecords: 0 };
  let raw: string;
  try {
    raw = fs.readFileSync(resolveContextTokenFilePath(accountId), "utf-8");
  } catch (err) {
    if (!isMissingContextTokenFile(err)) throw err;
    const rawId = deriveRawAccountId(accountId);
    if (!rawId) return snapshot;
    if (failedContextTokenClears.has(rawId)) {
      throw new Error("legacy context token snapshot could not be cleared");
    }
    try {
      raw = fs.readFileSync(resolveContextTokenFilePath(rawId), "utf-8");
    } catch (compatErr) {
      if (isMissingContextTokenFile(compatErr)) return snapshot;
      throw compatErr;
    }
  }
  const tokens: unknown = JSON.parse(raw);
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) {
    throw new TypeError("expected a context token object");
  }
  for (const [userId, token] of Object.entries(tokens)) {
    if (typeof token !== "string") {
      snapshot.invalidRecords++;
    } else if (token) {
      snapshot.tokens.set(userId.toLowerCase(), token);
    }
  }
  return snapshot;
}

/** Remove all context tokens for a given account (memory + disk). */
export function clearContextTokensForAccount(accountId: string): void {
  const rawId = deriveRawAccountId(accountId);
  const prefixes = rawId ? [`${accountId}:`, `${rawId}:`] : [`${accountId}:`];
  for (const k of [...contextTokenStore.keys()]) {
    if (prefixes.some((prefix) => k.startsWith(prefix))) {
      contextTokenStore.delete(k);
    }
  }
  unpersistedContextTokenKeys.delete(accountId);
  if (rawId) unpersistedContextTokenKeys.delete(rawId);
  for (const id of rawId ? [accountId, rawId] : [accountId]) {
    try {
      fs.unlinkSync(resolveContextTokenFilePath(id));
    } catch (err) {
      if (!isMissingContextTokenFile(err)) {
        failedContextTokenClears.add(accountId);
        if (rawId) failedContextTokenClears.add(rawId);
        logger.warn(
          `clearContextTokensForAccount: failed to remove account-scoped state: ${formatContextTokenStoreError(err)}`,
        );
        throw new Error("weixin: could not clear stored context tokens for a stale account");
      }
    }
    failedContextTokenClears.delete(id);
  }
  logger.info("clearContextTokensForAccount: cleared account-scoped tokens");
}

/** Store a context token for a given account+user pair (memory + disk). */
export function setContextToken(accountId: string, userId: string, token: string): void {
  const k = contextTokenKey(accountId, userId);
  contextTokenStore.set(k, token);
  logger.debug(`setContextToken: stored=true storeSize=${contextTokenStore.size}`);
  persistContextTokens(accountId, k);
}

function lookupContextToken(accountId: string, userId: string): { token?: string; unreadable?: true } {
  // A failed clear is unknown, not proof this account has no matching token.
  if (failedContextTokenClears.has(accountId)) return { unreadable: true };
  const key = contextTokenKey(accountId, userId);
  let token = contextTokenStore.get(key);
  if (token === undefined) {
    try {
      const snapshot = readContextTokens(accountId);
      if (snapshot.invalidRecords > 0) throw new TypeError("expected string context tokens");
      token = snapshot.tokens.get(userId.toLowerCase());
    } catch (err) {
      logger.warn(`getContextToken: failed to read account-scoped state: ${formatContextTokenStoreError(err)}`);
      return { unreadable: true };
    }
  }
  logger.debug(`getContextToken: found=${token !== undefined} storeSize=${contextTokenStore.size}`);
  return { token };
}

/** Retrieve an account-scoped token even in a process that has not started the gateway. */
export function getContextToken(accountId: string, userId: string): string | undefined {
  return lookupContextToken(accountId, userId).token;
}

/**
 * Find all accountIds that have an active contextToken for the given userId.
 * Used to infer the sending bot account from the recipient address when
 * accountId is not explicitly provided (e.g. cron delivery).
 *
 * Returns all matching accountIds (not just the first) so the caller can
 * detect ambiguity when multiple accounts have sessions with the same user.
 */
export function findAccountIdsByContextToken(accountIds: string[], userId: string): string[] {
  return accountIds.filter((id) => {
    const result = lookupContextToken(id, userId);
    if (result.unreadable) {
      throw new Error(
        "weixin: cannot determine which account to use because a context token store could not be read. " +
          "Specify accountId in the delivery config.",
      );
    }
    return result.token !== undefined;
  });
}

// ---------------------------------------------------------------------------
// Message ID generation
// ---------------------------------------------------------------------------

function generateMessageSid(): string {
  return generateId("openclaw-weixin");
}

/** Inbound context passed to the OpenClaw core pipeline (matches MsgContext shape). */
export type WeixinMsgContext = {
  Body: string;
  From: string;
  To: string;
  AccountId: string;
  OriginatingChannel: "openclaw-weixin";
  OriginatingTo: string;
  MessageSid: string;
  Timestamp?: number;
  Provider: "openclaw-weixin";
  ChatType: "direct";
  /**
   * The sender's wxid. Read by OpenClaw core's `buildInboundUserContextPrefix` to populate
   * the `sender_id` field of the inbound `Conversation info` metadata block, which downstream
   * memory plugins (e.g. honcho) use to route per-sender peer state. Without this, multi-user
   * scenarios collapse all senders into a single peer.
   */
  SenderId?: string;
  /** Optional session key for callers that attach routing metadata. */
  SessionKey?: string;
  context_token?: string;
  MediaUrl?: string;
  MediaPath?: string;
  MediaType?: string;
  /** Raw message body for framework command authorization. */
  CommandBody?: string;
  /** Whether the sender is authorized to execute slash commands. */
  CommandAuthorized?: boolean;
};

/** Returns true if the message item is a media type (image, video, file, or voice). */
export function isMediaItem(item: MessageItem): boolean {
  return (
    item.type === MessageItemType.IMAGE ||
    item.type === MessageItemType.VIDEO ||
    item.type === MessageItemType.FILE ||
    item.type === MessageItemType.VOICE
  );
}

/** Prepend quoted context from ref_msg to the message text, if present. */
function applyRefMsg(text: string, ref: MessageItem["ref_msg"]): string {
  if (!ref) return text;
  // Quoted media is passed as MediaPath; only include the current text as body.
  if (ref.message_item && isMediaItem(ref.message_item)) return text;
  // Build quoted context from both title and message_item content.
  const parts: string[] = [];
  if (ref.title) parts.push(ref.title);
  if (ref.message_item) {
    const refBody = bodyFromItemList([ref.message_item]);
    if (refBody) parts.push(refBody);
  }
  if (!parts.length) return text;
  return `[引用: ${parts.join(" | ")}]\n${text}`;
}

export function bodyFromItemList(itemList?: MessageItem[]): string {
  if (!itemList?.length) return "";
  for (const item of itemList) {
    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
      return applyRefMsg(String(item.text_item.text), item.ref_msg);
    }
    // 语音转文字：如果语音消息有 text 字段，直接使用文字内容
    if (item.type === MessageItemType.VOICE && item.voice_item?.text) {
      return applyRefMsg(item.voice_item.text, item.ref_msg);
    }
  }
  return "";
}

export type WeixinInboundMediaOpts = {
  /** Local path to decrypted image file. */
  decryptedPicPath?: string;
  /** Local path to transcoded/raw voice file (.wav or .silk). */
  decryptedVoicePath?: string;
  /** MIME type for the voice file (e.g. "audio/wav" or "audio/silk"). */
  voiceMediaType?: string;
  /** Local path to decrypted file attachment. */
  decryptedFilePath?: string;
  /** MIME type for the file attachment (guessed from file_name). */
  fileMediaType?: string;
  /** Local path to decrypted video file. */
  decryptedVideoPath?: string;
};

/**
 * Convert a WeixinMessage from getUpdates to the inbound MsgContext for the core pipeline.
 * Media: only pass MediaPath (local file, after CDN download + decrypt).
 * We never pass MediaUrl — the upstream CDN URL is encrypted/auth-only.
 * Priority when multiple media types present: image > video > file > voice.
 */
export function weixinMessageToMsgContext(
  msg: WeixinMessage,
  accountId: string,
  opts?: WeixinInboundMediaOpts,
): WeixinMsgContext {
  const from_user_id = msg.from_user_id ?? "";
  const stableSid = buildWeixinInboundDedupeKey(accountId, msg);
  const ctx: WeixinMsgContext = {
    Body: bodyFromItemList(msg.item_list),
    From: from_user_id,
    To: from_user_id,
    AccountId: accountId,
    OriginatingChannel: "openclaw-weixin",
    OriginatingTo: from_user_id,
    MessageSid: stableSid ?? generateMessageSid(),
    SenderId: from_user_id,
    Timestamp: msg.create_time_ms,
    Provider: "openclaw-weixin",
    ChatType: "direct",
  };
  if (msg.context_token) {
    ctx.context_token = msg.context_token;
  }

  if (opts?.decryptedPicPath) {
    ctx.MediaPath = opts.decryptedPicPath;
    ctx.MediaType = "image/*";
  } else if (opts?.decryptedVideoPath) {
    ctx.MediaPath = opts.decryptedVideoPath;
    ctx.MediaType = "video/mp4";
  } else if (opts?.decryptedFilePath) {
    ctx.MediaPath = opts.decryptedFilePath;
    ctx.MediaType = opts.fileMediaType ?? "application/octet-stream";
  } else if (opts?.decryptedVoicePath) {
    ctx.MediaPath = opts.decryptedVoicePath;
    ctx.MediaType = opts.voiceMediaType ?? "audio/wav";
  }

  return ctx;
}

/** Extract the context_token from an inbound WeixinMsgContext. */
export function getContextTokenFromMsgContext(ctx: WeixinMsgContext): string | undefined {
  return ctx.context_token;
}
