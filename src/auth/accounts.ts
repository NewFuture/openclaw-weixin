import fs from "node:fs";
import path from "node:path";

import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";

import { writeJsonFileAtomic } from "../storage/atomic-json.js";
import { resolveStateDir } from "../storage/state-dir.js";
import { logger } from "../util/logger.js";
import { redactError } from "../util/redact.js";
import { resolveFrameworkAllowFromPath } from "./pairing.js";

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";

// ---------------------------------------------------------------------------
// Account ID compatibility (legacy raw ID → normalized ID)
// ---------------------------------------------------------------------------

/**
 * Pattern-based reverse of normalizeWeixinAccountId for known weixin ID suffixes.
 * Used only as a compatibility fallback when loading accounts / sync bufs stored
 * under the old raw ID.
 * e.g. "b0f5860fdecb-im-bot" → "b0f5860fdecb@im.bot"
 */
export function deriveRawAccountId(normalizedId: string): string | undefined {
  if (normalizedId.endsWith("-im-bot")) {
    return `${normalizedId.slice(0, -7)}@im.bot`;
  }
  if (normalizedId.endsWith("-im-wechat")) {
    return `${normalizedId.slice(0, -10)}@im.wechat`;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Account index (persistent list of registered account IDs)
// ---------------------------------------------------------------------------

function resolveWeixinStateDir(): string {
  return path.join(resolveStateDir(), "openclaw-weixin");
}

function resolveAccountIndexPath(): string {
  return path.join(resolveWeixinStateDir(), "accounts.json");
}

function isMissingStateFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** Returns all accountIds registered via QR login. Writes must not depend on an unreadable index. */
export function listIndexedWeixinAccountIds(strict = false): string[] {
  const filePath = resolveAccountIndexPath();
  let entries: unknown[];
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new TypeError("expected an account index array");
    entries = parsed;
  } catch (error) {
    if (!strict || isMissingStateFile(error)) return [];
    logger.warn(`account index read failed: ${redactError(error)}`);
    throw new Error("weixin: could not read the saved account index");
  }
  if (!strict) return entries.filter((id): id is string => typeof id === "string" && id.trim() !== "");
  const ids = entries.filter(isStoredAccountId);
  if (ids.length !== entries.length) {
    logger.warn("account index read failed: invalid account id");
    throw new Error("weixin: the saved account index contains an invalid account id");
  }
  return ids;
}

/**
 * OpenClaw host sentinel passed to `auth.login` when the user omits `--account`.
 * Must never become a durable runtime / credential alias.
 */
export const HOST_DEFAULT_ACCOUNT_ID = "default";

/** Replace the persistent account index in a single atomic write. */
function writeAccountIndex(accountIds: string[]): void {
  writeJsonFileAtomic(resolveAccountIndexPath(), accountIds);
}

// ---------------------------------------------------------------------------
// Alias → primary hash map (logical; not a second monitor / state namespace)
// ---------------------------------------------------------------------------

function resolveAccountAliasMapPath(): string {
  return path.join(resolveWeixinStateDir(), "account-aliases.json");
}

type WeixinAccountAliasMap = Record<string, string>;

function loadAccountAliasMap(strict = false): WeixinAccountAliasMap {
  const filePath = resolveAccountAliasMapPath();
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new TypeError("expected an account alias map");
    }
    const out: WeixinAccountAliasMap = Object.create(null);
    for (const [alias, primary] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof primary !== "string" || !alias.trim() || !primary.trim()) {
        if (strict) throw new TypeError("expected nonempty account alias and primary ids");
        continue;
      }
      const a = alias.trim();
      const p = primary.trim();
      if (strict && (normalizeAccountId(a) !== a || !isStoredAccountId(p))) {
        throw new TypeError("expected valid account alias and primary ids");
      }
      out[a] = p;
    }
    return out;
  } catch (error) {
    if (!strict || isMissingStateFile(error)) return {};
    logger.warn(`account alias map read failed: ${redactError(error)}`);
    throw new Error("weixin: could not read the saved account alias map");
  }
}

function writeAccountAliasMap(map: WeixinAccountAliasMap): void {
  writeJsonFileAtomic(resolveAccountAliasMapPath(), map);
}

/** Resolve alias → primary hash, or return the id itself when it is already primary. */
export function resolvePrimaryAccountId(accountId: string): string {
  return primaryAccountIdFromAliases(accountId, loadAccountAliasMap());
}

function primaryAccountIdFromAliases(accountId: string, aliases: WeixinAccountAliasMap): string {
  const id = normalizeAccountId(accountId.trim());
  if (!id) return id;
  const mapped = Object.hasOwn(aliases, id) ? aliases[id] : undefined;
  return mapped ? normalizeAccountId(mapped) || id : id;
}

/** Reverse lookup: primary hash → public alias (if any). */
export function resolveAliasForPrimaryAccountId(primaryId: string): string | null {
  return aliasForPrimaryAccountId(primaryId, loadAccountAliasMap());
}

function aliasForPrimaryAccountId(primaryId: string, aliases: WeixinAccountAliasMap): string | null {
  const primary = normalizeAccountId(primaryId.trim());
  if (!primary) return null;
  for (const [alias, target] of Object.entries(aliases)) {
    if (normalizeAccountId(target) === primary) return alias;
  }
  return null;
}

/**
 * Public account id for bindings / inbound routing: alias when mapped, else primary.
 * Transport / poll cursor / context tokens / replay dedupe always stay on primary.
 */
export function resolvePublicAccountId(accountId: string): string {
  const primary = resolvePrimaryAccountId(accountId);
  return resolveAliasForPrimaryAccountId(primary) ?? primary;
}

function assertAliasMapBindable(alias: string, primary: string, map: WeixinAccountAliasMap): void {
  const existingPrimary = map[alias] ? normalizeAccountId(map[alias]) : null;
  if (existingPrimary && existingPrimary !== primary) {
    throw new Error(
      "weixin: requested --account alias is already bound to a different bot. " +
        "Choose another alias, or clear the existing alias mapping before rebinding.",
    );
  }
  for (const [otherAlias, target] of Object.entries(map)) {
    if (otherAlias === alias) continue;
    if (normalizeAccountId(target) === primary && otherAlias !== alias) {
      throw new Error(
        "weixin: this bot already has a different --account alias. " +
          "Clear the existing alias mapping before assigning a new one.",
      );
    }
  }
}

/**
 * Bind a stable alias to a primary bot-hash id (1:1).
 * Rejects conflicts where the alias or primary is already paired differently.
 */
export function bindWeixinAccountAlias(aliasId: string, primaryId: string): void {
  const alias = normalizeAccountId(aliasId.trim());
  const primary = normalizeAccountId(primaryId.trim());
  if (!alias || !primary) {
    throw new Error("weixin: alias and primary account id are required");
  }
  if (alias === primary) {
    throw new Error("weixin: alias must differ from the primary bot id");
  }
  if (alias.toLowerCase() === HOST_DEFAULT_ACCOUNT_ID) {
    throw new Error("weixin: host default sentinel cannot be used as an alias");
  }

  const map = loadAccountAliasMap(true);
  assertAliasMapBindable(alias, primary, map);
  map[alias] = primary;
  writeAccountAliasMap(map);
}

function boundAliasesForPrimaryId(primaryId: string, aliases: WeixinAccountAliasMap): string[] {
  return Object.entries(aliases)
    .filter(([, target]) => normalizeAccountId(target) === primaryId)
    .map(([alias]) => alias);
}

function unbindAliasesForPrimaryId(primaryId: string): void {
  const map = loadAccountAliasMap(true);
  let changed = false;
  for (const alias of boundAliasesForPrimaryId(primaryId, map)) {
    delete map[alias];
    changed = true;
  }
  if (changed) writeAccountAliasMap(map);
}

/**
 * Reject binding when a leftover alias credential file already holds a different
 * bot token. Never move sync / context / allow-list state between identities.
 */
function assertAliasCredentialCompatible(aliasId: string, primaryToken: string): void {
  const leftoverToken = loadWeixinAccount(aliasId, true)?.token?.trim();
  if (leftoverToken && leftoverToken !== primaryToken.trim()) {
    throw new Error(
      "weixin: requested --account alias already has credentials for a different bot. " +
        "Choose another alias, or clear the existing alias credentials before rebinding.",
    );
  }
}

/** Add accountId to the persistent index (no-op if already present). */
export function registerWeixinAccountId(accountId: string): void {
  const existing = listIndexedWeixinAccountIds(true);
  if (existing.includes(accountId)) return;
  writeAccountIndex([...existing, accountId]);
}

/** Remove accountId from the persistent index. */
export function unregisterWeixinAccountId(accountId: string): void {
  const existing = listIndexedWeixinAccountIds(true);
  const updated = existing.filter((id) => id !== accountId);
  if (updated.length !== existing.length) {
    writeAccountIndex(updated);
  }
}

/**
 * Remove stale accounts that share the same userId as the newly-bound account.
 * Called after a successful QR login to ensure only the latest account remains
 * for a given WeChat user, preventing ambiguous contextToken matches.
 *
 * @param keepAccountIds primary bot-hash ids that must not be deleted
 * @param userId WeChat user id whose other indexed accounts should be removed
 * @param onClearContextTokens callback to clear context tokens for the removed account
 */
export function clearStaleAccountsForUserId(
  keepAccountIds: string | readonly string[],
  userId: string,
  onClearContextTokens?: (accountId: string) => void,
): void {
  for (const target of findStaleAccountsForUserId(keepAccountIds, userId)) {
    removeStaleAccount(target, userId, onClearContextTokens);
  }
}

type StaleAccountTarget = { id: string; primaryId: string };
type PendingLogin = {
  aliasId: string | null;
  /**
   * Cleanup planning state:
   * - `undefined`: planning has not completed; outbound selection must fail closed.
   * - `[]`: planning completed with no stale accounts to remove.
   * - non-empty: validated stale accounts awaiting removal before outbound use.
   */
  staleAccounts?: StaleAccountTarget[];
};

function pushStaleTarget(targets: StaleAccountTarget[], seen: Set<string>, target: StaleAccountTarget): void {
  const key = `${target.primaryId}\0${target.id}`;
  if (seen.has(key)) return;
  seen.add(key);
  targets.push(target);
}

function findStaleAccountsForUserId(keepAccountIds: string | readonly string[], userId: string): StaleAccountTarget[] {
  if (!userId) return [];
  const aliases = loadAccountAliasMap(true);
  const keep = new Set(
    (Array.isArray(keepAccountIds) ? keepAccountIds : [keepAccountIds])
      .map((id) => primaryAccountIdFromAliases(id, aliases))
      .filter(Boolean),
  );
  if (keep.size === 0) return [];
  const targets: StaleAccountTarget[] = [];
  const seen = new Set<string>();
  for (const id of listIndexedWeixinAccountIds(true)) {
    const primaryId = primaryAccountIdFromAliases(id, aliases);
    if (keep.has(primaryId)) continue;
    const rawId = deriveRawAccountId(primaryId);
    const data =
      readAccountFile(resolveAccountPath(primaryId), "skip-malformed") ??
      (rawId ? readAccountFile(resolveAccountPath(rawId), "skip-malformed") : null) ??
      readAccountFile(resolveAccountPath(id), "skip-malformed");
    if (data?.userId?.trim() === userId) {
      // Carry forward unfinished cleanup targets from a stale primary before deleting it.
      if (data.pendingStaleAccountCleanup !== undefined) {
        validatePendingLogin(primaryId, data.pendingStaleAccountCleanup);
        for (const inherited of data.pendingStaleAccountCleanup.staleAccounts ?? []) {
          if (
            keep.has(inherited.primaryId) ||
            keep.has(primaryAccountIdFromAliases(inherited.id, aliases)) ||
            staleAccountConflict(inherited, userId, aliases)
          ) {
            continue;
          }
          pushStaleTarget(targets, seen, inherited);
        }
      }
      pushStaleTarget(targets, seen, { id, primaryId });
      if (
        rawId &&
        rawId !== id &&
        readAccountFile(resolveAccountPath(rawId), "skip-malformed")?.userId?.trim() === userId
      ) {
        pushStaleTarget(targets, seen, { id: rawId, primaryId });
      }
    }
  }
  return targets;
}

function removeStaleAccount(
  target: StaleAccountTarget,
  userId: string,
  onClearContextTokens?: (accountId: string) => void,
): void {
  const { id, primaryId } = target;
  const aliases = loadAccountAliasMap(true);
  const conflict = staleAccountConflict(target, userId, aliases);
  if (conflict) throw new Error(`weixin: ${conflict}; re-login with a fresh QR`);
  logger.info("clearStaleAccountsForUserId: removing stale account for same userId");
  const boundAliases = boundAliasesForPrimaryId(primaryId, aliases);
  const allIds = new Set([...boundAliases, primaryId, id]);
  for (const candidate of allIds) onClearContextTokens?.(candidate);
  // Clean retained alias files before removing primary credentials and alias mappings so retries can still verify them.
  for (const alias of boundAliases) clearWeixinAccount(alias);
  for (const candidate of new Set([primaryId, id])) {
    if (!boundAliases.includes(candidate)) clearWeixinAccount(candidate);
  }
  unbindAliasesForPrimaryId(primaryId);
  for (const candidate of allIds) unregisterWeixinAccountId(candidate);
}

function staleAccountConflict(
  target: StaleAccountTarget,
  userId: string,
  aliases: WeixinAccountAliasMap,
): string | null {
  // Verify surviving files before retrying a removal. Missing files may have
  // already been removed by an earlier attempt.
  const primaryData = loadScopedWeixinAccount(target.primaryId, true);
  const primaryToken = primaryData?.token?.trim();
  const boundAliases = new Set(boundAliasesForPrimaryId(target.primaryId, aliases));
  for (const candidate of new Set([target.primaryId, target.id])) {
    const normalized = normalizeAccountId(candidate);
    if (Object.hasOwn(aliases, normalized) && primaryAccountIdFromAliases(candidate, aliases) !== target.primaryId) {
      return "a pending stale account is bound to another primary";
    }
    if (candidate !== target.primaryId && boundAliases.has(normalized)) {
      continue;
    }
    const data = candidate === target.primaryId ? primaryData : readAccountFile(resolveAccountPath(candidate), true);
    if (data && data.userId?.trim() !== userId) {
      return "the owner of a pending stale account changed";
    }
  }
  for (const alias of boundAliases) {
    const aliasData = readAccountFile(resolveAccountPath(alias), true);
    if (!aliasData) continue;
    const aliasOwner = aliasData.userId?.trim();
    if (aliasOwner && aliasOwner !== userId) {
      return "the owner of a bound alias for a pending stale account changed";
    }
    const aliasToken = aliasData.token?.trim();
    if (!aliasOwner && aliasToken && (!primaryToken || aliasToken !== primaryToken)) {
      return "a bound alias for a pending stale account has credentials for another bot";
    }
  }
  return null;
}

function isStoredAccountId(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  const normalized = normalizeAccountId(value);
  return value === normalized || value === deriveRawAccountId(normalized);
}

function isValidPendingLogin(primaryId: string, value: PendingLogin): boolean {
  return Boolean(
    value &&
      (value.aliasId === null ||
        (typeof value.aliasId === "string" && resolveLoginAccountAlias(value.aliasId, primaryId) === value.aliasId)) &&
      (value.staleAccounts === undefined ||
        (Array.isArray(value.staleAccounts) &&
          value.staleAccounts.every(
            (target) =>
              target &&
              isStoredAccountId(target.id) &&
              isStoredAccountId(target.primaryId) &&
              normalizeAccountId(target.primaryId) === target.primaryId &&
              normalizeAccountId(target.id) !== primaryId &&
              target.primaryId !== primaryId,
          ))),
  );
}

function validatePendingLogin(primaryId: string, value: PendingLogin): void {
  if (!isValidPendingLogin(primaryId, value)) {
    throw new Error("weixin: saved login recovery state is invalid; re-login with a fresh QR");
  }
}

/**
 * Resolve a stable human alias to persist alongside the primary bot id.
 * Returns null for missing input, the primary bot id itself, the OpenClaw
 * `default` host sentinel, or an ephemeral UUID session key.
 */
export function resolveLoginAccountAlias(
  requestedAccountId: string | null | undefined,
  primaryNormalizedId: string,
): string | null {
  const raw = requestedAccountId?.trim();
  if (!raw) return null;
  const alias = normalizeAccountId(raw);
  if (!alias || alias === primaryNormalizedId) return null;
  if (alias.toLowerCase() === HOST_DEFAULT_ACCOUNT_ID) return null;
  // Ephemeral login session keys must never become durable account files.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(alias)) {
    return null;
  }
  return alias;
}

export type PersistWeixinLoginAccountsResult = {
  primaryId: string;
  aliasId: string | null;
  /**
   * Sole id registered for gateway `listAccountIds` / monitor startup.
   * Always the primary bot-hash — aliases are logical only.
   */
  canonicalId: string;
};

/**
 * Publish the primary bot-hash into the runtime index and drop any leftover
 * alias ids (or other drop candidates) so one bot token never starts two monitors.
 */
function publishPrimaryAccountIndex(primaryId: string, dropFromIndex: readonly string[] = []): void {
  const aliases = loadAccountAliasMap(true);
  const drop = new Set(
    [...dropFromIndex, ...Object.keys(aliases)].map((id) => id.trim()).filter((id) => id && id !== primaryId),
  );
  const next = listIndexedWeixinAccountIds(true)
    .map((id) => primaryAccountIdFromAliases(id, aliases))
    .filter((id) => id && id !== primaryId && !drop.has(id));
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const id of next) {
    if (seen.has(id)) continue;
    seen.add(id);
    deduped.push(id);
  }
  deduped.push(primaryId);
  writeAccountIndex(deduped);
}

function completePendingLogin(
  primaryId: string,
  onClearContextTokens?: (accountId: string) => void,
  options?: { replan?: boolean },
): PersistWeixinLoginAccountsResult {
  const data = readAccountFile(resolveAccountPath(primaryId), true);
  if (!data || data.pendingStaleAccountCleanup === undefined) {
    throw new Error("weixin: the saved login is missing; re-login with a fresh QR");
  }
  const { pendingStaleAccountCleanup: pending, ...credentials } = data;
  validatePendingLogin(primaryId, pending);
  const token = credentials.token?.trim();
  const userId = credentials.userId?.trim() ?? "";
  if (!token || (!userId && (pending.staleAccounts === undefined || pending.staleAccounts.length > 0))) {
    throw new Error("weixin: saved login recovery state is missing credentials or owner; re-login with a fresh QR");
  }
  const filePath = resolveAccountPath(primaryId);
  const { aliasId } = pending;
  const aliases = loadAccountAliasMap(true);
  // Validate alias compatibility and binding eligibility before excluding aliasId
  // from cleanup planning so rejected aliases never clear pending stale targets.
  if (aliasId) {
    assertAliasCredentialCompatible(aliasId, token);
    assertAliasMapBindable(aliasId, primaryId, aliases);
  }
  const keep = [primaryId, ...(aliasId ? [aliasId, primaryAccountIdFromAliases(aliasId, aliases)] : [])];
  let staleAccounts: StaleAccountTarget[];
  if (pending.staleAccounts === undefined) {
    staleAccounts = findStaleAccountsForUserId(keep, userId);
  } else if (options?.replan) {
    const retained = pending.staleAccounts.filter((target) => {
      if (keep.includes(target.primaryId) || keep.includes(normalizeAccountId(target.id))) return false;
      return !staleAccountConflict(target, userId, aliases);
    });
    const merged: StaleAccountTarget[] = [];
    const seen = new Set<string>();
    for (const target of [...findStaleAccountsForUserId(keep, userId), ...retained]) {
      pushStaleTarget(merged, seen, target);
    }
    staleAccounts = merged;
  } else {
    staleAccounts = pending.staleAccounts;
  }
  for (const target of staleAccounts) {
    const conflict = staleAccountConflict(target, userId, aliases);
    if (conflict) throw new Error(`weixin: ${conflict}; re-login with a fresh QR`);
  }

  if (aliasId) {
    bindWeixinAccountAlias(aliasId, primaryId);
  }
  if (pending.staleAccounts === undefined || options?.replan) {
    writeJsonFileAtomic(filePath, { ...data, pendingStaleAccountCleanup: { ...pending, staleAccounts } });
  }
  // Retain the saved login until the primary is discoverable and stale state is gone.
  publishPrimaryAccountIndex(primaryId, aliasId ? [aliasId] : []);
  for (const target of staleAccounts) removeStaleAccount(target, userId, onClearContextTokens);
  writeJsonFileAtomic(filePath, credentials);
  return { primaryId, aliasId, canonicalId: primaryId };
}

function listPendingLogins(exclude?: ReadonlySet<string>): { id: string; userId: string; pending: PendingLogin }[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(resolveAccountsDir(), { withFileTypes: true });
  } catch (error) {
    if (isMissingStateFile(error)) return [];
    logger.warn(`login recovery scan failed: ${redactError(error)}`);
    throw new Error("weixin: could not check for a pending login");
  }
  return entries.flatMap((entry) => {
    const id = entry.name.slice(0, -5);
    if (!entry.isFile() || !entry.name.endsWith(".json") || !id || normalizeAccountId(id) !== id || exclude?.has(id))
      return [];
    const data = readAccountFile(resolveAccountPath(id), "skip-malformed");
    const pending = data?.pendingStaleAccountCleanup;
    if (pending === undefined) return [];
    validatePendingLogin(id, pending);
    return [{ id, userId: data?.userId?.trim() ?? "", pending }];
  });
}

function findPendingLogin(requestedId: string | null, resolvedPrimaryId: string | null): string | undefined {
  if (
    resolvedPrimaryId &&
    readAccountFile(resolveAccountPath(resolvedPrimaryId), true)?.pendingStaleAccountCleanup !== undefined
  ) {
    return resolvedPrimaryId;
  }
  const candidates = listPendingLogins().filter(
    ({ id, pending }) => requestedId === null || id === resolvedPrimaryId || pending.aliasId === requestedId,
  );
  if (candidates.length > 1) {
    throw new Error("weixin: multiple accounts have pending cleanup; specify the account or re-login with a fresh QR");
  }
  return candidates[0]?.id;
}

/**
 * Persist QR-login credentials under the server bot-hash id. When the caller
 * passed a stable `--account` alias, record a 1:1 alias→hash mapping for
 * bindings / outbound resolution — without indexing the alias or starting a
 * second monitor, and without relocating state namespaces onto the alias.
 */
export function persistWeixinLoginAccounts(params: {
  botAccountId: string;
  token: string;
  baseUrl?: string;
  userId?: string;
  requestedAccountId?: string | null;
  onClearContextTokens?: (accountId: string) => void;
}): PersistWeixinLoginAccountsResult {
  const primaryId = normalizeAccountId(params.botAccountId);
  if (!primaryId) {
    throw new Error("weixin: bot accountId is required after login");
  }
  const aliasId = resolveLoginAccountAlias(params.requestedAccountId, primaryId);
  const existing = readAccountFile(resolveAccountPath(primaryId), "skip-malformed");
  const savedOwner = existing?.userId?.trim() || undefined;
  const confirmedOwner = params.userId?.trim() || undefined;
  const effectiveOwner = confirmedOwner ?? savedOwner;
  const previous = existing?.pendingStaleAccountCleanup;
  const hasValidPrevious = previous !== undefined && isValidPendingLogin(primaryId, previous);
  if (previous !== undefined && !hasValidPrevious) {
    logger.warn("persistWeixinLoginAccounts: replacing invalid recovery data after QR confirmation");
  }
  const previousTargets =
    hasValidPrevious && effectiveOwner && effectiveOwner === savedOwner ? previous?.staleAccounts : undefined;
  const initialStaleAccounts: StaleAccountTarget[] | undefined =
    previousTargets !== undefined
      ? previousTargets.filter(
          (target) => target.primaryId !== primaryId && normalizeAccountId(target.id) !== primaryId,
        )
      : confirmedOwner || (hasValidPrevious && savedOwner)
        ? undefined
        : [];
  // Persist the fresh credentials and unfinished recovery targets before reading
  // shared state so a transient alias/index read error cannot lose the new token
  // or drop unfinished targets before alias validation and binding succeed.
  saveWeixinAccount(primaryId, {
    token: params.token,
    baseUrl: params.baseUrl,
    userId: confirmedOwner,
    pendingStaleAccountCleanup: { aliasId, staleAccounts: initialStaleAccounts },
  });
  return completePendingLogin(primaryId, params.onClearContextTokens, { replan: previousTargets !== undefined });
}

export type MigrateBoundAccountToAliasResult = PersistWeixinLoginAccountsResult;

/**
 * When QR login returns `alreadyConnected` / `binded_redirect`, bind a requested
 * stable `--account` alias onto an unambiguous local primary (hash) account.
 *
 * Does not rename the runtime account id: the primary hash stays indexed and
 * owns all state. Without an alias, only a recorded cleanup can be resumed.
 * Throws when an alias source or the pending cleanup target is ambiguous.
 */
export function migrateBoundAccountToAlias(params: {
  requestedAccountId?: string | null;
  onClearContextTokens?: (accountId: string) => void;
}): MigrateBoundAccountToAliasResult | null {
  // primary id unknown until we resolve the source credential; pass "" so only
  // sentinel / UUID / empty checks apply before we know the hash id.
  const aliasId = resolveLoginAccountAlias(params.requestedAccountId, "");
  const existingPrimary = aliasId ? primaryAccountIdFromAliases(aliasId, loadAccountAliasMap(true)) : null;
  const pendingPrimary = findPendingLogin(aliasId, existingPrimary);
  if (pendingPrimary) {
    return completePendingLogin(pendingPrimary, params.onClearContextTokens);
  }
  if (!aliasId) return null;
  if (existingPrimary && existingPrimary !== aliasId) {
    // Alias already mapped — ensure the primary remains the sole indexed id.
    publishPrimaryAccountIndex(existingPrimary, [aliasId]);
    return { primaryId: existingPrimary, aliasId, canonicalId: existingPrimary };
  }

  const indexedWithToken = listIndexedWeixinAccountIds()
    .map((id) => {
      const primary = resolvePrimaryAccountId(id);
      return { primary, data: loadWeixinAccount(primary) ?? loadWeixinAccount(id) };
    })
    .filter((entry): entry is { primary: string; data: WeixinAccountData } => Boolean(entry.data?.token?.trim()));

  const uniquePrimaries = new Map<string, { primary: string; data: WeixinAccountData }>();
  for (const entry of indexedWithToken) {
    uniquePrimaries.set(entry.primary, entry);
  }

  if (uniquePrimaries.size === 0) {
    throw new Error(
      "weixin: already connected, but no local credentials are available to bind the requested --account alias. " +
        "Clear stale state or re-login with a fresh QR (force) so a token is issued.",
    );
  }

  if (uniquePrimaries.size > 1) {
    throw new Error(
      `weixin: already connected, but multiple bound accounts are ambiguous (${uniquePrimaries.size}). ` +
        "Re-login with force for a single account, or remove the extra credentials before binding --account.",
    );
  }

  const source = [...uniquePrimaries.values()][0];
  const token = source.data.token?.trim();
  if (!token) {
    throw new Error(
      "weixin: already connected, but the matched account has no token to bind to the requested --account alias.",
    );
  }

  // Rerun with --account <existing-hash>: treat as no-op (not an alias bind).
  if (aliasId === source.primary) {
    return null;
  }

  if (source.data.pendingStaleAccountCleanup !== undefined) {
    throw new Error("weixin: complete pending login cleanup with the original account before changing its alias");
  }
  writeJsonFileAtomic(resolveAccountPath(source.primary), {
    ...source.data,
    pendingStaleAccountCleanup: { aliasId, staleAccounts: source.data.userId?.trim() ? undefined : [] },
  });
  return completePendingLogin(source.primary, params.onClearContextTokens);
}

// ---------------------------------------------------------------------------
// Account store (per-account credential files)
// ---------------------------------------------------------------------------

/** Unified per-account data: token + baseUrl in one file. */
export type WeixinAccountData = {
  token?: string;
  savedAt?: string;
  baseUrl?: string;
  /** Last linked Weixin user id from QR login (optional). */
  userId?: string;
  /** Confirmed login work that must survive partial state writes. */
  pendingStaleAccountCleanup?: PendingLogin;
};

function resolveAccountsDir(): string {
  return path.join(resolveWeixinStateDir(), "accounts");
}

function resolveAccountPath(accountId: string): string {
  return path.join(resolveAccountsDir(), `${accountId}.json`);
}

/**
 * Legacy single-file token: `credentials/openclaw-weixin/credentials.json` (pre per-account files).
 */
function loadLegacyToken(): string | undefined {
  const legacyPath = path.join(resolveStateDir(), "credentials", "openclaw-weixin", "credentials.json");
  try {
    if (!fs.existsSync(legacyPath)) return undefined;
    const raw = fs.readFileSync(legacyPath, "utf-8");
    const parsed = JSON.parse(raw) as { token?: string };
    return typeof parsed.token === "string" ? parsed.token : undefined;
  } catch {
    return undefined;
  }
}

function readAccountFile(filePath: string, strict: boolean | "skip-malformed" = false): WeixinAccountData | null {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    if (!strict || isMissingStateFile(error)) return null;
    logger.warn(`saved account read failed: ${redactError(error)}`);
    throw new Error("weixin: could not read saved account data");
  }
  try {
    const data: unknown = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new TypeError("expected saved account data");
    }
    const record = data as Record<string, unknown>;
    if (["token", "savedAt", "baseUrl", "userId"].some((key) => key in record && typeof record[key] !== "string")) {
      throw new TypeError("expected text fields in saved account data");
    }
    return record as WeixinAccountData;
  } catch (error) {
    if (!strict) return null;
    logger.warn(`saved account read failed: ${redactError(error)}`);
    if (strict === "skip-malformed") return null;
    throw new Error("weixin: could not read saved account data");
  }
}

function loadScopedWeixinAccount(accountId: string, strict: boolean): WeixinAccountData | null {
  // Primary: try given accountId (normalized IDs written after this change).
  const primary = readAccountFile(resolveAccountPath(accountId), strict);
  if (primary) return primary;

  // Compatibility: if the given ID is normalized, derive the old raw filename
  // (e.g. "b0f5860fdecb-im-bot" → "b0f5860fdecb@im.bot") for existing installs.
  const rawId = deriveRawAccountId(accountId);
  if (rawId) {
    const compat = readAccountFile(resolveAccountPath(rawId), strict);
    if (compat) return compat;
  }

  return null;
}

function loadSharedLegacyAccount(): WeixinAccountData | null {
  const token = loadLegacyToken();
  return token ? { token } : null;
}

/** Load account data by ID, with compatibility fallbacks. */
export function loadWeixinAccount(accountId: string, strict = false): WeixinAccountData | null {
  return loadScopedWeixinAccount(accountId, strict) ?? loadSharedLegacyAccount();
}

/**
 * Persist account data after QR login (merges into existing file).
 * - token: overwritten when provided.
 * - baseUrl: stored when non-empty; resolveWeixinAccount falls back to DEFAULT_BASE_URL.
 * - userId: set when `update.userId` is provided; omitted from file when cleared to empty.
 */
export function saveWeixinAccount(
  accountId: string,
  update: { token?: string; baseUrl?: string; userId?: string; pendingStaleAccountCleanup?: PendingLogin },
): void {
  const existing = loadWeixinAccount(accountId) ?? {};

  const token = update.token?.trim() || existing.token;
  const baseUrl = update.baseUrl?.trim() || existing.baseUrl;
  const userId = update.userId !== undefined ? update.userId.trim() || undefined : existing.userId?.trim() || undefined;
  const pendingStaleAccountCleanup = update.pendingStaleAccountCleanup ?? existing.pendingStaleAccountCleanup;

  const data: WeixinAccountData = {
    ...(token ? { token, savedAt: new Date().toISOString() } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(userId ? { userId } : {}),
    ...(pendingStaleAccountCleanup ? { pendingStaleAccountCleanup } : {}),
  };

  writeJsonFileAtomic(resolveAccountPath(accountId), data);
}

/**
 * Remove all files associated with an account:
 *   - accounts/{accountId}.json                  (credentials)
 *   - accounts/{accountId}.sync.json             (getUpdates sync buf)
 *   - accounts/{accountId}.context-tokens.json   (context tokens on disk)
 *   - credentials/openclaw-weixin-{accountId}-allowFrom.json (authorized users)
 */
export function clearWeixinAccount(accountId: string): void {
  const dir = resolveAccountsDir();
  const accountFiles = [
    path.join(dir, `${accountId}.json`),
    path.join(dir, `${accountId}.sync.json`),
    path.join(dir, `${accountId}.context-tokens.json`),
    resolveFrameworkAllowFromPath(accountId),
  ];
  for (const file of accountFiles) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (isMissingStateFile(error)) continue;
      logger.warn(`saved account cleanup failed: ${redactError(error)}`);
      throw new Error("weixin: could not remove saved stale-account state");
    }
  }
}

/**
 * Resolve the openclaw.json config file path.
 * Checks OPENCLAW_CONFIG env var, then state dir.
 */
function resolveConfigPath(): string {
  const envPath = process.env.OPENCLAW_CONFIG?.trim();
  if (envPath) return envPath;
  return path.join(resolveStateDir(), "openclaw.json");
}

/**
 * Read `routeTag` from openclaw.json (for callers without an `OpenClawConfig` object).
 * Checks per-account `channels.<id>.accounts[accountId].routeTag` first, then section-level
 * `channels.<id>.routeTag`. Matches `feat_weixin_extension` behavior; channel key is `"openclaw-weixin"`.
 *
 * The config is cached after the first read since routeTag does not change at runtime.
 */
let cachedRouteTagSection: Record<string, unknown> | null | undefined;

function loadRouteTagSection(): Record<string, unknown> | null {
  if (cachedRouteTagSection !== undefined) return cachedRouteTagSection;
  try {
    const configPath = resolveConfigPath();
    if (!fs.existsSync(configPath)) {
      cachedRouteTagSection = null;
      return null;
    }
    const raw = fs.readFileSync(configPath, "utf-8");
    const cfg = JSON.parse(raw) as Record<string, unknown>;
    const channels = cfg.channels as Record<string, unknown> | undefined;
    const section = (channels?.["openclaw-weixin"] as Record<string, unknown>) ?? null;
    cachedRouteTagSection = section;
    return section;
  } catch {
    cachedRouteTagSection = null;
    return null;
  }
}

export function loadConfigRouteTag(accountId?: string): string | undefined {
  const section = loadRouteTagSection();
  if (!section) return undefined;
  if (accountId) {
    const accounts = section.accounts as Record<string, Record<string, unknown>> | undefined;
    const tag = accounts?.[accountId]?.routeTag;
    if (typeof tag === "number") return String(tag);
    if (typeof tag === "string" && tag.trim()) return tag.trim();
  }
  if (typeof section.routeTag === "number") return String(section.routeTag);
  return typeof section.routeTag === "string" && section.routeTag.trim() ? section.routeTag.trim() : undefined;
}

/**
 * Read `botAgent` from `channels.openclaw-weixin.botAgent` in openclaw.json.
 * Returns the raw configured string (caller is responsible for sanitization)
 * or undefined when not set. Reuses the cached channel section.
 */
export function loadConfigBotAgent(): string | undefined {
  const section = loadRouteTagSection();
  if (!section) return undefined;
  const value = section.botAgent;
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Bump the channel timestamp in the current source config after login.
 * The host owns the write and automatic reload policy.
 */
export async function triggerWeixinChannelReload(): Promise<void> {
  try {
    const { mutateConfigFile } = await import("openclaw/plugin-sdk/config-mutation");
    await mutateConfigFile({
      base: "source",
      afterWrite: { mode: "auto" },
      mutate(draft) {
        draft.channels ??= {};
        draft.channels["openclaw-weixin"] = {
          ...draft.channels["openclaw-weixin"],
          channelConfigUpdatedAt: new Date().toISOString(),
        };
      },
    });
    logger.info("triggerWeixinChannelReload: wrote channel config to openclaw.json");
  } catch (err) {
    logger.warn(`triggerWeixinChannelReload: failed to update config: ${redactError(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Account resolution (merge config + stored credentials)
// ---------------------------------------------------------------------------

export type ResolvedWeixinAccount = {
  /**
   * Requested / host-facing account id (may be a stable alias).
   * Gateway status/start/stop for transport use {@link primaryId}.
   */
  accountId: string;
  /** Primary bot-hash id: monitor, poll cursor, context tokens, replay dedupe. */
  primaryId: string;
  /** Stable alias when one is bound to {@link primaryId}; otherwise null. */
  aliasId: string | null;
  baseUrl: string;
  cdnBaseUrl: string;
  token?: string;
  enabled: boolean;
  /** true when a token has been obtained via QR login. */
  configured: boolean;
  name?: string;
};

type WeixinAccountConfig = {
  name?: string;
  enabled?: boolean;
  cdnBaseUrl?: string;
  /** Optional SKRouteTag source; read from openclaw.json when `accountId` is passed to `loadConfigRouteTag`. */
  routeTag?: number | string;
};

type WeixinSectionConfig = WeixinAccountConfig & {
  accounts?: Record<string, WeixinAccountConfig>;
  /** Written on each successful login; see triggerWeixinChannelReload. */
  channelConfigUpdatedAt?: string;
};

/**
 * List primary bot-hash account ids for gateway monitors.
 * Alias keys are never returned — they resolve via {@link resolveWeixinAccount}.
 */
export function listWeixinAccountIds(_cfg: OpenClawConfig): string[] {
  return listPrimaryAccountIds(loadAccountAliasMap());
}

function listPrimaryAccountIds(aliases: WeixinAccountAliasMap, strict = false): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of listIndexedWeixinAccountIds(strict)) {
    const primary = primaryAccountIdFromAliases(id, aliases);
    if (!primary || seen.has(primary)) continue;
    seen.add(primary);
    out.push(primary);
  }
  return out;
}

function assertNotTargetedByPendingCleanup(primaryId: string, data: WeixinAccountData | null): void {
  const targetOwner = data?.userId?.trim() ?? "";
  for (const { id, userId, pending } of listPendingLogins()) {
    if (id === primaryId) continue;
    if (pending.staleAccounts === undefined) {
      if (!userId || (targetOwner && targetOwner === userId)) {
        throw new Error("weixin: cannot send from an account awaiting stale-account cleanup");
      }
      continue;
    }
    if (pending.staleAccounts.some((target) => target.primaryId === primaryId)) {
      throw new Error("weixin: cannot send from an account awaiting stale-account cleanup");
    }
  }
}

/** Resolve automatic outbound candidates from the same alias snapshot and respect active recovery plans. */
export function listWeixinOutboundAccounts(cfg: OpenClawConfig): ResolvedWeixinAccount[] {
  const aliases = loadAccountAliasMap(true);
  const ids = listPrimaryAccountIds(aliases, true);
  const pendingRemovals = new Set<string>();
  let hasUnresolvedPendingCleanup = false;
  for (const { pending } of listPendingLogins(new Set(ids))) {
    if (pending.staleAccounts === undefined) hasUnresolvedPendingCleanup = true;
    else for (const target of pending.staleAccounts) pendingRemovals.add(target.primaryId);
  }
  const accounts = ids.map((primaryId) => {
    const data = loadScopedWeixinAccount(primaryId, true) ?? (ids.length === 1 ? loadSharedLegacyAccount() : null);
    const pending = data?.pendingStaleAccountCleanup;
    if (pending !== undefined) {
      validatePendingLogin(primaryId, pending);
      if (pending.staleAccounts === undefined) hasUnresolvedPendingCleanup = true;
      else for (const target of pending.staleAccounts) pendingRemovals.add(target.primaryId);
    }
    return buildWeixinAccount(cfg, primaryId, primaryId, aliases, data);
  });
  if (
    hasUnresolvedPendingCleanup ||
    accounts.some((account) => account.enabled && pendingRemovals.has(account.primaryId))
  ) {
    throw new Error("weixin: cannot determine which account to use during pending stale-account cleanup");
  }
  return accounts;
}

/** Resolve a weixin account by ID (alias or primary), merging config and stored credentials. */
export function resolveWeixinAccount(
  cfg: OpenClawConfig,
  accountId?: string | null,
  options?: { outbound: true },
): ResolvedWeixinAccount {
  const raw = accountId?.trim();
  if (!raw) {
    throw new Error("weixin: accountId is required (no default account)");
  }
  const requestedId = normalizeAccountId(raw);
  const aliases = loadAccountAliasMap(options?.outbound);
  const primaryId = primaryAccountIdFromAliases(requestedId, aliases);
  let data: WeixinAccountData | null;
  if (options?.outbound) {
    const ids = listPrimaryAccountIds(aliases, true);
    if (!ids.includes(primaryId)) {
      return buildWeixinAccount(cfg, requestedId, primaryId, aliases, null);
    }
    data = loadScopedWeixinAccount(primaryId, true);
    if (!data && ids.length === 1) {
      data = loadSharedLegacyAccount();
    }
    assertNotTargetedByPendingCleanup(primaryId, data);
  } else {
    data = loadWeixinAccount(primaryId) ?? loadWeixinAccount(requestedId);
  }
  return buildWeixinAccount(cfg, requestedId, primaryId, aliases, data);
}

function buildWeixinAccount(
  cfg: OpenClawConfig,
  requestedId: string,
  primaryId: string,
  aliases: WeixinAccountAliasMap,
  accountData: WeixinAccountData | null,
): ResolvedWeixinAccount {
  const aliasId = aliasForPrimaryAccountId(primaryId, aliases);
  const section = cfg.channels?.["openclaw-weixin"] as WeixinSectionConfig | undefined;
  const accounts = section?.accounts;
  const accountCfg: WeixinAccountConfig =
    accounts?.[requestedId] ?? (aliasId ? accounts?.[aliasId] : undefined) ?? accounts?.[primaryId] ?? section ?? {};

  const token = accountData?.token?.trim() || undefined;
  const stateBaseUrl = accountData?.baseUrl?.trim() || "";

  return {
    accountId: requestedId,
    primaryId,
    aliasId,
    baseUrl: stateBaseUrl || DEFAULT_BASE_URL,
    cdnBaseUrl: accountCfg.cdnBaseUrl?.trim() || CDN_BASE_URL,
    token,
    enabled: accountCfg.enabled !== false,
    configured: Boolean(token),
    name: accountCfg.name?.trim() || undefined,
  };
}
