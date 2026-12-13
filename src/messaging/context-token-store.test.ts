import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const logger = {
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return { logger: { ...logger, withAccount: () => logger } };
});

vi.mock("../util/logger.js", () => ({ logger: mocks.logger }));

let stateDir: string;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-weixin-context-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
  vi.stubEnv("OPENCLAW_OAUTH_DIR", path.join(stateDir, "oauth"));
  vi.resetModules();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.doUnmock("../auth/login-qr.js");
  vi.doUnmock("openclaw/plugin-sdk/config-mutation");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("context-token-store", () => {
  it("stores, retrieves, and overwrites an account-scoped token", async () => {
    const store = await loadStore();

    store.setContextToken("account-a", "user-a", "token-old");
    store.setContextToken("account-a", "user-a", "token-new");

    expect(store.getContextToken("account-a", "user-a")).toBe("token-new");
    expect(store.getContextToken("account-a", "unknown-user")).toBeUndefined();
  });

  it("normalizes mixed-case user IDs in memory and on disk", async () => {
    const store = await loadStore();

    store.setContextToken("account-case", "User-MiXeD@im.wechat", "token-old");
    store.setContextToken("account-case", "USER-MIXED@im.wechat", "token-new");

    expect(store.getContextToken("account-case", "user-mixed@im.wechat")).toBe("token-new");
    expect(store.findAccountIdsByContextToken(["account-case"], "USER-MIXED@im.wechat")).toEqual(["account-case"]);
    expect(readAccountFile("account-case")).toEqual({ "user-mixed@im.wechat": "token-new" });
    const debugLogs = mocks.logger.debug.mock.calls.flat().join(" ");
    expect(debugLogs).not.toContain("account-case");
    expect(debugLogs).not.toContain("User-MiXeD@im.wechat");
  });

  it("keeps distinct normalized user IDs separate within an account", async () => {
    const store = await loadStore();

    store.setContextToken("account-users", "User-One@im.wechat", "token-one");
    store.setContextToken("account-users", "User-Two@im.wechat", "token-two");

    expect(store.getContextToken("account-users", "user-one@im.wechat")).toBe("token-one");
    expect(store.getContextToken("account-users", "user-two@im.wechat")).toBe("token-two");
    expect(readAccountFile("account-users")).toEqual({
      "user-one@im.wechat": "token-one",
      "user-two@im.wechat": "token-two",
    });
  });

  it("loads a persisted token after a fresh module load without gateway startup", async () => {
    const firstStore = await loadStore();
    firstStore.setContextToken("account-restart", "User-Restart@im.wechat", "token-persisted");

    vi.resetModules();
    const restartedStore = await loadStore();

    expect(restartedStore.getContextToken("account-restart", "user-restart@im.wechat")).toBe("token-persisted");
    const logs = [...mocks.logger.debug.mock.calls, ...mocks.logger.info.mock.calls].flat().join(" ");
    expect(logs).not.toContain("account-restart");
    expect(logs).not.toContain("User-Restart@im.wechat");
    expect(logs).not.toContain("token-persisted");
  });

  it.each(["startup", "on demand"])("restores legacy mixed-case keys %s", async (mode) => {
    writeAccountFile("account-legacy", {
      "User-Legacy@im.wechat": "token-old",
      "USER-LEGACY@im.wechat": "token-legacy",
    });
    const store = await loadStore();

    if (mode === "startup") {
      store.restoreContextTokens("account-legacy");
      fs.unlinkSync(accountFilePath("account-legacy"));
    }

    expect(store.getContextToken("account-legacy", "user-legacy@im.wechat")).toBe("token-legacy");
  });

  it("preserves valid startup tokens when a snapshot has an invalid record", async () => {
    writeAccountFile("account-a", { "User-Kept": "token-kept", "user-invalid": null });
    const gateway = await loadStore();
    gateway.restoreContextTokens("account-a");

    gateway.setContextToken("account-a", "user-new", "token-new");

    expect(readAccountFile("account-a")).toEqual({ "user-kept": "token-kept", "user-new": "token-new" });
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining("invalidRecords=1"));
    expect(mocks.logger.warn.mock.calls.flat().join(" ")).not.toContain("user-invalid");
  });

  it("uses the only eligible persisted token for a cold outbound send", async () => {
    const { sendText, fetch } = await prepareColdOutbound();
    const to = "user-test@im.wechat";

    await expect(sendText({ cfg: {}, to, text: "hello" })).resolves.toMatchObject({ channel: "openclaw-weixin" });

    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.test/ilink/bot/sendmessage",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer bot-token-account-b" }) }),
    );
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      msg: { to_user_id: to, context_token: "context-b" },
    });
  });

  it("does not select a persisted stale account in another process while cleanup is pending", async () => {
    const { sendText, fetch } = await prepareColdOutbound();
    const { saveWeixinAccount } = await import("../auth/accounts.js");
    const to = "user-test@im.wechat";
    writeAccountFile("account-a", { [to]: "stale-token" });
    writeAccountFile("account-b", {});
    saveWeixinAccount("account-b", {
      userId: "test-owner",
      pendingStaleAccountCleanup: { aliasId: null, staleAccounts: [{ id: "account-a", primaryId: "account-a" }] },
    });

    await expect(sendText({ cfg: {}, to, text: "hello" })).rejects.toThrow("pending stale-account cleanup");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("stops automatic sending when a confirmed login is still missing from the index", async () => {
    const { sendText, fetch } = await prepareColdOutbound(["account-a"]);
    const { persistWeixinLoginAccounts, saveWeixinAccount } = await import("../auth/accounts.js");
    const to = "user-test@im.wechat";
    saveWeixinAccount("account-a", { userId: "test-owner" });
    writeAccountFile("account-a", { [to]: "stale-token" });
    const index = path.join(stateDir, "openclaw-weixin", "accounts.json");
    const rename = fs.renameSync.bind(fs);
    const failPublication = vi.spyOn(fs, "renameSync").mockImplementation((from, target) => {
      if (target === index) throw new Error("synthetic publication failure");
      rename(from, target);
    });
    try {
      expect(() =>
        persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "fresh", userId: "test-owner" }),
      ).toThrow("synthetic publication failure");
    } finally {
      failPublication.mockRestore();
    }

    await expect(sendText({ cfg: {}, to, text: "hello" })).rejects.toThrow("pending stale-account cleanup");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["unindexed", "indexed"] as const)(
    "rejects automatic cold sends when an %s account has an unresolved cleanup plan",
    async (placement) => {
      const { sendText, fetch } = await prepareColdOutbound(
        placement === "unindexed" ? ["account-a"] : ["account-a", "account-b"],
      );
      const { saveWeixinAccount } = await import("../auth/accounts.js");
      const to = "user-test@im.wechat";
      saveWeixinAccount("account-a", { userId: "test-owner" });
      writeAccountFile("account-a", { [to]: "stale-token" });
      writeAccountFile("account-b", {});
      saveWeixinAccount(placement === "unindexed" ? "new-im-bot" : "account-b", {
        token: "fresh-token",
        userId: "test-owner",
        pendingStaleAccountCleanup: { aliasId: null, staleAccounts: undefined },
      });

      await expect(sendText({ cfg: {}, to, text: "hello" })).rejects.toThrow("pending stale-account cleanup");
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("blocks explicit cold sends to accounts targeted by pending cleanup while allowing unrelated accounts", async () => {
    const { fetch } = await prepareColdOutbound(["account-a", "account-b"]);
    const { persistWeixinLoginAccounts, saveWeixinAccount } = await import("../auth/accounts.js");
    const to = "user-test@im.wechat";
    saveWeixinAccount("account-a", { userId: "test-owner" });
    saveWeixinAccount("account-b", { userId: "other-owner" });
    writeAccountFile("account-a", { [to]: "stale-token" });
    const store = await loadStore();
    vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("synthetic unlink failure"), { code: "EACCES" });
    });
    expect(() =>
      persistWeixinLoginAccounts({
        botAccountId: "new@im.bot",
        token: "fresh-token",
        userId: "test-owner",
        onClearContextTokens: store.clearContextTokensForAccount,
      }),
    ).toThrow("could not clear stored context tokens");

    vi.resetModules();
    const { weixinPlugin } = await import("../channel.js");
    const freshSendText = weixinPlugin.outbound?.sendText;
    const freshSendMedia = weixinPlugin.outbound?.sendMedia;
    if (!freshSendText || !freshSendMedia) throw new Error("Weixin outbound adapters are missing");

    await expect(freshSendText({ cfg: {}, to, text: "hello", accountId: "account-a" })).rejects.toThrow(
      "stale-account cleanup",
    );
    await expect(freshSendMedia({ cfg: {}, to, text: "hello", accountId: "account-a" })).rejects.toThrow(
      "stale-account cleanup",
    );
    expect(fetch).not.toHaveBeenCalled();

    await expect(freshSendText({ cfg: {}, to, text: "hello", accountId: "account-b" })).resolves.toMatchObject({
      channel: "openclaw-weixin",
    });
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer bot-token-account-b" });

    // Unresolved pending cleanup plan also blocks explicit sends for same-owner stale primaries while allowing unrelated owners.
    fetch.mockClear();
    const { saveWeixinAccount: saveFresh } = await import("../auth/accounts.js");
    saveFresh("new-im-bot", {
      token: "fresh-token",
      userId: "test-owner",
      pendingStaleAccountCleanup: { aliasId: null, staleAccounts: undefined },
    });
    await expect(freshSendText({ cfg: {}, to, text: "hello", accountId: "account-a" })).rejects.toThrow(
      "stale-account cleanup",
    );
    expect(fetch).not.toHaveBeenCalled();
    await expect(freshSendText({ cfg: {}, to, text: "hello", accountId: "account-b" })).resolves.toMatchObject({
      channel: "openclaw-weixin",
    });
  });

  it("rejects explicit cold sends through a former alias after its primary is cleaned up", async () => {
    const { sendText, sendMedia, fetch } = await prepareColdOutbound(["legacy-alias"]);
    const { persistWeixinLoginAccounts, saveWeixinAccount } = await import("../auth/accounts.js");
    const to = "user-test@im.wechat";
    saveWeixinAccount("legacy-alias", { token: "tok-old", userId: "test-owner" });
    writeAccountFile("legacy-alias", { [to]: "context-legacy" });
    persistWeixinLoginAccounts({
      botAccountId: "old@im.bot",
      token: "tok-old",
      userId: "test-owner",
      requestedAccountId: "legacy-alias",
    });
    const store = await loadStore();
    persistWeixinLoginAccounts({
      botAccountId: "new@im.bot",
      token: "tok-new",
      userId: "test-owner",
      onClearContextTokens: store.clearContextTokensForAccount,
    });

    await expect(sendText({ cfg: {}, to, text: "hello", accountId: "legacy-alias" })).rejects.toThrow(
      "weixin not configured",
    );
    await expect(sendMedia({ cfg: {}, to, text: "hello", accountId: "legacy-alias" })).rejects.toThrow(
      "weixin not configured",
    );
    expect(fetch).not.toHaveBeenCalled();

    // Even if leftover files survive from an older version, an unregistered former alias is rejected.
    saveWeixinAccount("orphaned-alias", { token: "tok-orphan", userId: "test-owner" });
    writeAccountFile("orphaned-alias", { [to]: "context-orphan" });
    await expect(sendText({ cfg: {}, to, text: "hello", accountId: "orphaned-alias" })).rejects.toThrow(
      "weixin not configured",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("re-reads a refreshed context token after a local cold media upload completes", async () => {
    const { sendMedia, fetch } = await prepareColdOutbound(["account-b"]);
    const to = "user-test@im.wechat";
    const mediaUrl = path.join(stateDir, "example.txt");
    fs.writeFileSync(mediaUrl, "synthetic attachment");
    fetch
      .mockResolvedValueOnce(Response.json({ upload_full_url: "https://cdn.example.test/upload" }))
      .mockImplementationOnce(async () => {
        writeAccountFile("account-b", { [to]: "context-b-refreshed" });
        return new Response(null, { headers: { "x-encrypted-param": "synthetic-download" } });
      });

    await expect(sendMedia({ cfg: {}, to, text: "", mediaUrl, accountId: "account-b" })).resolves.toMatchObject({
      channel: "openclaw-weixin",
    });

    const [, options] = fetch.mock.calls.at(-1) ?? [];
    expect(JSON.parse(String(options?.body))).toMatchObject({
      msg: { to_user_id: to, context_token: "context-b-refreshed" },
    });

    fetch.mockClear();
    fetch
      .mockResolvedValueOnce(Response.json({ upload_full_url: "https://cdn.example.test/upload" }))
      .mockImplementationOnce(async () => {
        fs.unlinkSync(accountFilePath("account-b"));
        return new Response(null, { headers: { "x-encrypted-param": "synthetic-download" } });
      });

    await expect(sendMedia({ cfg: {}, to, text: "", mediaUrl, accountId: "account-b" })).rejects.toThrow(
      "contextToken missing",
    );
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://api.example.test/ilink/bot/getuploadurl",
      "https://cdn.example.test/upload",
    ]);
  });

  it("re-checks primary admission, credentials, and token across upload and caption requests", async () => {
    const { sendMedia, fetch } = await prepareColdOutbound(["account-b"]);
    const { saveWeixinAccount, unregisterWeixinAccountId } = await import("../auth/accounts.js");
    const to = "user-test@im.wechat";
    const mediaUrl = path.join(stateDir, "caption.txt");
    fs.writeFileSync(mediaUrl, "synthetic attachment");

    // Token refreshed during caption request is used for the attachment request.
    fetch
      .mockResolvedValueOnce(Response.json({ upload_full_url: "https://cdn.example.test/upload" }))
      .mockResolvedValueOnce(new Response(null, { headers: { "x-encrypted-param": "synthetic-download" } }))
      .mockImplementationOnce(async () => {
        writeAccountFile("account-b", { [to]: "context-b-after-caption" });
        return new Response("{}");
      })
      .mockResolvedValueOnce(new Response("{}"));

    await expect(sendMedia({ cfg: {}, to, text: "caption", mediaUrl, accountId: "account-b" })).resolves.toMatchObject({
      channel: "openclaw-weixin",
    });
    const captionBody = JSON.parse(String(fetch.mock.calls[2]?.[1]?.body));
    const attachmentBody = JSON.parse(String(fetch.mock.calls[3]?.[1]?.body));
    expect(captionBody.msg.context_token).toBe("context-b");
    expect(attachmentBody.msg.context_token).toBe("context-b-after-caption");

    // Cross-process cleanup targeting account-b during CDN upload blocks sending even if token file remains.
    fetch.mockClear();
    saveWeixinAccount("account-b", { token: "bot-token-account-b", userId: "test-owner" });
    fetch
      .mockResolvedValueOnce(Response.json({ upload_full_url: "https://cdn.example.test/upload" }))
      .mockImplementationOnce(async () => {
        saveWeixinAccount("new-im-bot", {
          token: "fresh-token",
          userId: "test-owner",
          pendingStaleAccountCleanup: {
            aliasId: null,
            staleAccounts: [{ id: "account-b", primaryId: "account-b" }],
          },
        });
        return new Response(null, { headers: { "x-encrypted-param": "synthetic-download" } });
      });

    await expect(sendMedia({ cfg: {}, to, text: "", mediaUrl, accountId: "account-b" })).rejects.toThrow(
      "stale-account cleanup",
    );
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://api.example.test/ilink/bot/getuploadurl",
      "https://cdn.example.test/upload",
    ]);

    // Unregistering or rotating credentials during caption request blocks attachment send.
    fs.unlinkSync(path.join(stateDir, "openclaw-weixin", "accounts", "new-im-bot.json"));
    fetch.mockClear();
    fetch
      .mockResolvedValueOnce(Response.json({ upload_full_url: "https://cdn.example.test/upload" }))
      .mockResolvedValueOnce(new Response(null, { headers: { "x-encrypted-param": "synthetic-download" } }))
      .mockImplementationOnce(async () => {
        unregisterWeixinAccountId("account-b");
        return new Response("{}");
      });

    await expect(sendMedia({ cfg: {}, to, text: "caption", mediaUrl, accountId: "account-b" })).rejects.toThrow(
      "account state changed",
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("re-runs automatic selection on media revalidation, preserving empty accountId and rejecting new ambiguity or pending cleanup", async () => {
    const { sendMedia, fetch } = await prepareColdOutbound(["account-a", "account-b"]);
    const { saveWeixinAccount } = await import("../auth/accounts.js");
    const to = "user-test@im.wechat";
    const mediaUrl = path.join(stateDir, "auto.txt");
    fs.writeFileSync(mediaUrl, "synthetic attachment");

    // Empty string accountId stays on the automatic branch during revalidation.
    fetch
      .mockResolvedValueOnce(Response.json({ upload_full_url: "https://cdn.example.test/upload" }))
      .mockResolvedValueOnce(new Response(null, { headers: { "x-encrypted-param": "synthetic-download" } }))
      .mockResolvedValueOnce(new Response("{}"));
    await expect(sendMedia({ cfg: {}, to, text: "", mediaUrl, accountId: "" })).resolves.toMatchObject({
      channel: "openclaw-weixin",
    });

    // If another enabled account gains a matching token during upload, revalidation rejects ambiguity.
    fetch.mockClear();
    fetch
      .mockResolvedValueOnce(Response.json({ upload_full_url: "https://cdn.example.test/upload" }))
      .mockImplementationOnce(async () => {
        writeAccountFile("account-a", { [to]: "context-a" });
        return new Response(null, { headers: { "x-encrypted-param": "synthetic-download" } });
      });
    await expect(sendMedia({ cfg: {}, to, text: "", mediaUrl })).rejects.toThrow("ambiguous account");
    expect(fetch).toHaveBeenCalledTimes(2);

    // If an unresolved cleanup plan appears for any owner during upload, automatic revalidation rejects.
    fs.unlinkSync(accountFilePath("account-a"));
    fetch.mockClear();
    fetch
      .mockResolvedValueOnce(Response.json({ upload_full_url: "https://cdn.example.test/upload" }))
      .mockImplementationOnce(async () => {
        saveWeixinAccount("other-new-im-bot", {
          token: "tok-other",
          userId: "other-owner",
          pendingStaleAccountCleanup: { aliasId: null, staleAccounts: undefined },
        });
        return new Response(null, { headers: { "x-encrypted-param": "synthetic-download" } });
      });
    await expect(sendMedia({ cfg: {}, to, text: "", mediaUrl })).rejects.toThrow("pending stale-account cleanup");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reads legacy raw-ID context-token snapshots on ENOENT and fails closed on read errors", async () => {
    const { sendText, fetch } = await prepareColdOutbound(["legacy@im.bot"]);
    const to = "user-test@im.wechat";
    writeAccountFile("legacy@im.bot", { [to]: "context-raw-legacy" });

    // Sole legacy account indexed under raw ID resolves normalized primary and loads raw-ID snapshot.
    await expect(sendText({ cfg: {}, to, text: "hello" })).resolves.toMatchObject({ channel: "openclaw-weixin" });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toMatchObject({
      msg: { to_user_id: to, context_token: "context-raw-legacy" },
    });

    // With another matching account, automatic selection detects ambiguity instead of picking the wrong sender.
    fetch.mockClear();
    const { registerWeixinAccountId, saveWeixinAccount } = await import("../auth/accounts.js");
    registerWeixinAccountId("account-b");
    saveWeixinAccount("account-b", { token: "bot-token-account-b", baseUrl: "https://api.example.test" });
    writeAccountFile("account-b", { [to]: "context-b" });

    await expect(sendText({ cfg: {}, to, text: "hello" })).rejects.toThrow("ambiguous account");
    expect(fetch).not.toHaveBeenCalled();

    // Unreadable raw-ID snapshot fails closed instead of treating legacy account as non-match.
    const rawFile = accountFilePath("legacy@im.bot");
    const read = fs.readFileSync.bind(fs);
    vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (file === rawFile) throw Object.assign(new Error(rawFile), { code: "EACCES" });
      return read(file, options);
    });
    await expect(sendText({ cfg: {}, to, text: "hello" })).rejects.toThrow("cannot determine which account to use");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("blocks cold sends to a stale account after a login alias-conflict failure", async () => {
    const { sendText, fetch } = await prepareColdOutbound(["old-alias"]);
    const { persistWeixinLoginAccounts, saveWeixinAccount } = await import("../auth/accounts.js");
    const to = "user-test@im.wechat";
    saveWeixinAccount("old-alias", { token: "bot-token-old-alias", userId: "test-owner" });
    writeAccountFile("old-alias", { [to]: "context-old" });

    expect(() =>
      persistWeixinLoginAccounts({
        botAccountId: "new@im.bot",
        token: "bot-token-new",
        userId: "test-owner",
        requestedAccountId: "old-alias",
      }),
    ).toThrow(/different bot/i);

    await expect(sendText({ cfg: {}, to, text: "hello" })).rejects.toThrow("pending stale-account cleanup");
    await expect(sendText({ cfg: {}, to, text: "hello", accountId: "old-alias" })).rejects.toThrow(
      "stale-account cleanup",
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([true, false])("limits shared legacy credentials to a single registered account (%s)", async (single) => {
    const { sendText, sendMedia, fetch } = await prepareColdOutbound(
      single ? ["account-b"] : ["account-a", "account-b"],
    );
    const dir = path.join(stateDir, "credentials", "openclaw-weixin");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "credentials.json"), '{"token":"legacy-token"}');
    fs.unlinkSync(path.join(stateDir, "openclaw-weixin", "accounts", "account-b.json"));
    const send = sendText({ cfg: {}, to: "user-test@im.wechat", text: "hello" });

    if (single) {
      await expect(send).resolves.toMatchObject({ channel: "openclaw-weixin" });
      expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer legacy-token" });
    } else {
      await expect(send).rejects.toThrow("weixin not configured");
      await expect(
        sendMedia({ cfg: {}, to: "user-test@im.wechat", text: "hello", accountId: "account-b" }),
      ).rejects.toThrow("weixin not configured");
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it.each(["invalid JSON", "invalid alias entry", "EACCES"])(
    "rejects automatic and explicit sends with %s in the alias map",
    async (failure) => {
      const { sendText, sendMedia, fetch } = await prepareColdOutbound();
      const { bindWeixinAccountAlias } = await import("../auth/accounts.js");
      bindWeixinAccountAlias("disabled-alias", "account-b");
      writeAccountFile("disabled-alias", { "user-test@im.wechat": "old-alias-token" });
      const aliases = path.join(stateDir, "openclaw-weixin", "account-aliases.json");
      if (failure === "invalid JSON") {
        fs.writeFileSync(aliases, "{invalid");
      } else if (failure === "invalid alias entry") {
        fs.writeFileSync(aliases, '{"disabled-alias":null}');
      } else {
        const read = fs.readFileSync.bind(fs);
        vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
          if (file === aliases) throw Object.assign(new Error(aliases), { code: "EACCES" });
          return read(file, options);
        });
      }

      const cfg = { channels: { "openclaw-weixin": { accounts: { "disabled-alias": { enabled: false } } } } };
      await expect(sendText({ cfg, to: "user-test@im.wechat", text: "hello" })).rejects.toThrow("account alias map");
      const explicit = { cfg, to: "user-test@im.wechat", text: "hello", accountId: "disabled-alias" };
      await expect(sendText(explicit)).rejects.toThrow("account alias map");
      await expect(sendMedia(explicit)).rejects.toThrow("account alias map");
      expect(fetch).not.toHaveBeenCalled();
      expect(mocks.logger.warn.mock.calls.flat().join(" ")).not.toContain(aliases);
    },
  );

  it.each([
    ["accounts.json", "{invalid", "saved account index"],
    ["accounts.json", undefined, "saved account index"],
    ["accounts/account-b.json", "null", "saved account data"],
    ["accounts/account-b.json", undefined, "saved account data"],
    [
      "accounts/account-b.json",
      '{"pendingStaleAccountCleanup":{"aliasId":null,"staleAccounts":["invalid"]}}',
      "saved login recovery state is invalid",
    ],
  ])("rejects a cold send when %s is unreadable or invalid (%s)", async (relativePath, raw, message) => {
    const { sendText, fetch } = await prepareColdOutbound();
    const file = path.join(stateDir, "openclaw-weixin", ...relativePath.split("/"));
    if (raw !== undefined) fs.writeFileSync(file, raw);
    else {
      const read = fs.readFileSync.bind(fs);
      vi.spyOn(fs, "readFileSync").mockImplementation((target, options) => {
        if (target === file) throw Object.assign(new Error(file), { code: "EACCES" });
        return read(target, options);
      });
    }

    await expect(sendText({ cfg: {}, to: "user-test@im.wechat", text: "hello" })).rejects.toThrow(message);
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.logger.warn.mock.calls.flat().join(" ")).not.toContain(file);
  });

  it("uses the only enabled account when a disabled peer is awaiting cleanup", async () => {
    const { sendText, fetch } = await prepareColdOutbound();
    const { saveWeixinAccount } = await import("../auth/accounts.js");
    saveWeixinAccount("account-b", {
      userId: "test-owner",
      pendingStaleAccountCleanup: { aliasId: null, staleAccounts: [{ id: "account-a", primaryId: "account-a" }] },
    });
    fs.writeFileSync(accountFilePath("account-a"), "{invalid");
    const cfg = { channels: { "openclaw-weixin": { accounts: { "account-a": { enabled: false } } } } };

    await expect(sendText({ cfg, to: "user-test@im.wechat", text: "hello" })).resolves.toMatchObject({
      channel: "openclaw-weixin",
    });
    expect(fetch.mock.calls[0]?.[1]?.headers).toMatchObject({ Authorization: "Bearer bot-token-account-b" });
  });

  it.each(["attachment", "text fallback through an alias"])(
    "uses a persisted token for a cold media %s",
    async (kind) => {
      const { sendMedia, fetch } = await prepareColdOutbound();
      const to = "user-test@im.wechat";
      let mediaUrl: string | undefined;
      let accountId: string | undefined;
      if (kind === "attachment") {
        mediaUrl = path.join(stateDir, "example.txt");
        fs.writeFileSync(mediaUrl, "synthetic attachment");
        fetch
          .mockResolvedValueOnce(Response.json({ upload_full_url: "https://cdn.example.test/upload" }))
          .mockResolvedValueOnce(new Response(null, { headers: { "x-encrypted-param": "synthetic-download" } }));
      } else {
        const { bindWeixinAccountAlias } = await import("../auth/accounts.js");
        accountId = "test-alias";
        bindWeixinAccountAlias(accountId, "account-b");
        writeAccountFile(accountId, { [to]: "wrong-token" });
      }

      await expect(
        sendMedia({ cfg: {}, to, text: mediaUrl ? "" : "hello", mediaUrl, accountId }),
      ).resolves.toMatchObject({
        channel: "openclaw-weixin",
      });

      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        ...(mediaUrl ? ["https://api.example.test/ilink/bot/getuploadurl", "https://cdn.example.test/upload"] : []),
        "https://api.example.test/ilink/bot/sendmessage",
      ]);
      const [, options] = fetch.mock.calls.at(-1) ?? [];
      expect(options?.headers).toMatchObject({ Authorization: "Bearer bot-token-account-b" });
      expect(JSON.parse(String(options?.body))).toMatchObject({
        msg: {
          to_user_id: to,
          context_token: "context-b",
          item_list: mediaUrl ? [{ file_item: { file_name: "example.txt" } }] : [{ text_item: { text: "hello" } }],
        },
      });
    },
  );

  it.each([
    ["ambiguous", '{"user-test@im.wechat":"context-a"}', "ambiguous account"],
    ["unreadable", "{invalid", "cannot determine which account to use"],
  ])("does not fetch or upload media with an %s candidate set", async (_case, raw, message) => {
    const { sendMedia, fetch } = await prepareColdOutbound();
    fs.writeFileSync(accountFilePath("account-a"), raw);

    await expect(
      sendMedia({ cfg: {}, to: "user-test@im.wechat", text: "", mediaUrl: "https://media.example.test/file.txt" }),
    ).rejects.toThrow(message);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["missing", "malformed", "unreadable"])(
    "rejects a sole candidate's %s token before media I/O",
    async (failure) => {
      const { sendMedia, fetch } = await prepareColdOutbound(["account-b"]);
      fetch.mockRejectedValue(new Error("unexpected media fetch"));
      const file = accountFilePath("account-b");
      if (failure === "missing") {
        fs.unlinkSync(file);
      } else if (failure === "malformed") {
        fs.writeFileSync(file, "{invalid");
      } else {
        const read = fs.readFileSync.bind(fs);
        vi.spyOn(fs, "readFileSync").mockImplementation((target, options) => {
          if (target === file) throw Object.assign(new Error("synthetic read failure"), { code: "EACCES" });
          return read(target, options);
        });
      }

      await expect(
        sendMedia({ cfg: {}, to: "user-test@im.wechat", text: "", mediaUrl: "https://media.example.test/file.txt" }),
      ).rejects.toThrow("contextToken missing");
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a matching token", '{"user-test@im.wechat":"token-disabled"}'],
    ["an unreadable snapshot", "{invalid"],
  ])("excludes a disabled account with %s before cold token matching", async (_case, raw) => {
    const { sendText, fetch } = await prepareColdOutbound(["account-a", "account-b", "account-c"]);
    fs.writeFileSync(accountFilePath("account-a"), raw);

    await expect(
      sendText({
        cfg: { channels: { "openclaw-weixin": { accounts: { "account-a": { enabled: false } } } } },
        to: "user-test@im.wechat",
        text: "hello",
      }),
    ).resolves.toMatchObject({ channel: "openclaw-weixin" });

    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://api.example.test/ilink/bot/sendmessage",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer bot-token-account-b" }) }),
    );
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid JSON", "{invalid"],
    ["an invalid recipient record", '{"user-test@im.wechat":null}'],
    ["EACCES", undefined],
  ])("refuses to infer a sender when a candidate has %s", async (_failure, raw) => {
    const { sendText, fetch } = await prepareColdOutbound();
    const badFile = accountFilePath("account-a");
    if (raw !== undefined) {
      fs.writeFileSync(badFile, raw);
    } else {
      const read = fs.readFileSync.bind(fs);
      vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
        if (file === badFile) throw Object.assign(new Error("synthetic filesystem error"), { code: "EACCES" });
        return read(file, options);
      });
    }

    await expect(sendText({ cfg: {}, to: "user-test@im.wechat", text: "hello" })).rejects.toThrow(
      "cannot determine which account to use",
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining("<state-file>"));

    await expect(
      sendText({ cfg: {}, to: "user-test@im.wechat", text: "hello", accountId: "account-b" }),
    ).resolves.toMatchObject({ channel: "openclaw-weixin" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps all matches when inference finds both cached and persisted tokens", async () => {
    const store = await loadStore();
    store.setContextToken("account-a", "shared-user", "token-a");
    writeAccountFile("account-b", { "Shared-User": "token-b" });

    expect(store.findAccountIdsByContextToken(["account-a", "account-b", "account-c"], "SHARED-USER")).toEqual([
      "account-a",
      "account-b",
    ]);
    expect(store.getContextToken("account-c", "shared-user")).toBeUndefined();
  });

  it("loads other recipients without overwriting newer cached tokens or rewriting the file", async () => {
    const store = await loadStore();
    store.setContextToken("account-a", "user-a", "token-fresh");
    const onDisk = { "User-A": "token-stale", "User-B": "token-b" };
    writeAccountFile("account-a", onDisk);
    const readFile = vi.spyOn(fs, "readFileSync");

    expect(store.getContextToken("account-a", "user-a")).toBe("token-fresh");
    expect(readFile).not.toHaveBeenCalled();
    expect(store.getContextToken("account-a", "user-b")).toBe("token-b");
    expect(store.getContextToken("account-a", "user-a")).toBe("token-fresh");
    expect(readAccountFile("account-a")).toEqual(onDisk);
  });

  it("does not cache an unrelated recipient during an on-demand lookup", async () => {
    writeAccountFile("account-a", { "user-a": "token-a", "USER-B": "token-old" });
    const store = await loadStore();
    expect(store.getContextToken("account-a", "user-a")).toBe("token-a");

    writeAccountFile("account-a", { "user-a": "token-a", "USER-B": "token-new" });

    expect(store.getContextToken("account-a", "user-b")).toBe("token-new");
  });

  it("reads a refreshed snapshot for the same recipient without replacing a locally updated token", async () => {
    const store = await loadStore();
    writeAccountFile("account-a", { "user-a": "token-first" });
    expect(store.getContextToken("account-a", "user-a")).toBe("token-first");

    writeAccountFile("account-a", { "user-a": "token-refreshed" });
    expect(store.getContextToken("account-a", "user-a")).toBe("token-refreshed");

    store.setContextToken("account-a", "user-a", "token-local");
    writeAccountFile("account-a", { "user-a": "token-other-process" });
    expect(store.getContextToken("account-a", "user-a")).toBe("token-local");
  });

  it("keeps the previous complete snapshot visible until a gateway write is renamed", async () => {
    const reader = await loadStore();
    vi.resetModules();
    const gateway = await loadStore();
    gateway.setContextToken("account-a", "user-a", "token-old");
    const rename = fs.renameSync.bind(fs);
    let tokenDuringWrite: string | undefined;
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      tokenDuringWrite = reader.getContextToken("account-a", "user-a");
      rename(from, to);
    });

    gateway.setContextToken("account-a", "user-a", "token-new");

    expect(tokenDuringWrite).toBe("token-old");
    expect(readAccountFile("account-a")).toEqual({ "user-a": "token-new" });
  });

  it("keeps the previous snapshot and removes temporary state when replacement fails", async () => {
    const gateway = await loadStore();
    gateway.setContextToken("account-a", "user-a", "token-old");
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("synthetic filesystem error"), { code: "EACCES" });
    });

    gateway.setContextToken("account-a", "user-a", "token-new");

    expect(gateway.getContextToken("account-a", "user-a")).toBe("token-new");
    expect(readAccountFile("account-a")).toEqual({ "user-a": "token-old" });
    expect(fs.readdirSync(path.dirname(accountFilePath("account-a")))).toEqual(["account-a.context-tokens.json"]);
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining("persistContextTokens: failed"));
  });

  it("preserves an unpersisted token during reload but still restores other tokens", async () => {
    const gateway = await loadStore();
    gateway.setContextToken("account-a", "user-a", "token-a-old");
    gateway.setContextToken("account-a", "user-b", "token-b-old");
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("synthetic filesystem error"), { code: "EACCES" });
    });
    gateway.setContextToken("account-a", "USER-A", "token-a-new");
    writeAccountFile("account-a", { "USER-A": "token-a-old", "user-b": "token-b-new" });

    gateway.restoreContextTokens("account-a");

    expect(gateway.getContextToken("account-a", "user-a")).toBe("token-a-new");
    expect(gateway.getContextToken("account-a", "user-b")).toBe("token-b-new");
    gateway.setContextToken("account-a", "user-b", "token-b-new");
    expect(readAccountFile("account-a")).toEqual({ "user-a": "token-a-new", "user-b": "token-b-new" });

    writeAccountFile("account-a", { "user-a": "token-a-from-disk" });
    gateway.restoreContextTokens("account-a");
    expect(gateway.getContextToken("account-a", "user-a")).toBe("token-a-from-disk");
  });

  it("keeps identical user IDs isolated across accounts on disk and in memory", async () => {
    const store = await loadStore();
    store.setContextToken("account-a", "shared-user", "token-account-a");
    store.setContextToken("account-b", "shared-user", "token-account-b");

    expect(store.getContextToken("account-a", "shared-user")).toBe("token-account-a");
    expect(store.getContextToken("account-b", "shared-user")).toBe("token-account-b");
    expect(store.findAccountIdsByContextToken(["account-a", "account-b", "account-c"], "shared-user")).toEqual([
      "account-a",
      "account-b",
    ]);
    expect(readAccountFile("account-a")).toEqual({ "shared-user": "token-account-a" });
    expect(readAccountFile("account-b")).toEqual({ "shared-user": "token-account-b" });
  });

  it("clears only the requested account from memory and disk", async () => {
    const store = await loadStore();
    store.setContextToken("account-a", "shared-user", "token-account-a");
    store.setContextToken("account-b", "shared-user", "token-account-b");

    store.clearContextTokensForAccount("account-a");

    expect(store.getContextToken("account-a", "shared-user")).toBeUndefined();
    expect(store.getContextToken("account-b", "shared-user")).toBe("token-account-b");
    expect(fs.existsSync(accountFilePath("account-a"))).toBe(false);
    expect(fs.existsSync(accountFilePath("account-b"))).toBe(true);
    expect(mocks.logger.info.mock.calls.flat().join(" ")).not.toContain("account-a");
  });

  it("does not reload stale disk tokens after a failed clear", async () => {
    const store = await loadStore();
    store.setContextToken("account-a", "user-a", "token-stale");
    vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("synthetic filesystem error"), { code: "EACCES" });
    });

    expect(() => store.clearContextTokensForAccount("account-a")).toThrow("could not clear stored context tokens");
    store.restoreContextTokens("account-a");

    expect(readAccountFile("account-a")).toEqual({ "user-a": "token-stale" });
    expect(store.getContextToken("account-a", "user-a")).toBeUndefined();
    writeAccountFile("account-b", { "user-a": "other-token" });
    expect(() => store.findAccountIdsByContextToken(["account-b", "account-a"], "user-a")).toThrow(
      "cannot determine which account to use",
    );
    store.setContextToken("account-a", "user-b", "token-fresh");
    expect(readAccountFile("account-a")).toEqual({ "user-b": "token-fresh" });
    writeAccountFile("account-a", { "user-c": "token-c" });
    store.restoreContextTokens("account-a");
    fs.unlinkSync(accountFilePath("account-a"));
    expect(store.getContextToken("account-a", "user-c")).toBe("token-c");
  });

  it.each(["default", "test-alias", "new-im-bot"])(
    "retries pending stale cleanup on an already-connected login for %s",
    async (id) => {
      const { loadWeixinAccount, registerWeixinAccountId, saveWeixinAccount } = await import("../auth/accounts.js");
      saveWeixinAccount("old-im-bot", { token: "old-bot-token", userId: "test-owner" });
      registerWeixinAccountId("old-im-bot");
      writeAccountFile("old-im-bot", { "test-recipient": "old-context" });
      saveWeixinAccount("other-im-bot", { token: "other-bot-token", userId: "other-owner" });
      registerWeixinAccountId("other-im-bot");
      const waitForWeixinLogin = vi
        .fn()
        .mockResolvedValueOnce({
          connected: true,
          accountId: "new@im.bot",
          botToken: "new-bot-token",
          userId: "test-owner",
          message: "confirmed",
        })
        .mockResolvedValue({ connected: false, alreadyConnected: true, message: "already connected" });
      vi.doMock("../auth/login-qr.js", () => ({ waitForWeixinLogin }));
      const mutateConfigFile = vi.fn(async () => {});
      vi.doMock("openclaw/plugin-sdk/config-mutation", () => ({ mutateConfigFile }));
      const getLogin = async () => {
        const { weixinPlugin } = await import("../channel.js");
        const login = weixinPlugin.gateway?.loginWithQrWait;
        if (!login) throw new Error("Weixin QR login adapter is missing");
        return login;
      };
      const request = { accountId: id, timeoutMs: 1000 };
      const login = await getLogin();
      vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
        throw Object.assign(new Error("synthetic unlink failure"), { code: "EACCES" });
      });

      await expect(login(request)).rejects.toThrow("could not clear stored context tokens");
      expect(loadWeixinAccount("new-im-bot")?.pendingStaleAccountCleanup?.staleAccounts).toEqual([
        { id: "old-im-bot", primaryId: "old-im-bot" },
      ]);
      expect(mutateConfigFile).not.toHaveBeenCalled();

      vi.resetModules();
      await expect((await getLogin())(request)).resolves.toMatchObject({ connected: true });

      const { listIndexedWeixinAccountIds } = await import("../auth/accounts.js");
      expect(listIndexedWeixinAccountIds()).toEqual(["other-im-bot", "new-im-bot"]);
      expect(fs.existsSync(accountFilePath("old-im-bot"))).toBe(false);
      expect(loadWeixinAccount("new-im-bot")).not.toHaveProperty("pendingStaleAccountCleanup");
      await vi.waitFor(() => expect(mutateConfigFile).toHaveBeenCalledOnce());
    },
  );

  it("reports failed stale-account cleanup and removes persisted tokens on retry", async () => {
    const { clearStaleAccountsForUserId, listIndexedWeixinAccountIds, registerWeixinAccountId, saveWeixinAccount } =
      await import("../auth/accounts.js");
    saveWeixinAccount("account-stale", { token: "bot-token", userId: "test-owner" });
    registerWeixinAccountId("account-stale");
    writeAccountFile("account-stale", { "test-recipient": "token-stale" });
    const gateway = await loadStore();
    vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      throw Object.assign(new Error(accountFilePath("account-stale")), { code: "EACCES" });
    });

    expect(() =>
      clearStaleAccountsForUserId("account-current", "test-owner", gateway.clearContextTokensForAccount),
    ).toThrow(/^weixin: could not clear stored context tokens for a stale account$/);
    expect(listIndexedWeixinAccountIds()).toContain("account-stale");

    vi.resetModules();
    const freshStore = await loadStore();
    expect(freshStore.findAccountIdsByContextToken(["account-stale"], "test-recipient")).toEqual(["account-stale"]);
    clearStaleAccountsForUserId("account-current", "test-owner", freshStore.clearContextTokensForAccount);
    expect(listIndexedWeixinAccountIds()).not.toContain("account-stale");

    vi.resetModules();
    expect((await loadStore()).getContextToken("account-stale", "test-recipient")).toBeUndefined();
  });

  it.each(["{not-json", '"invalid-token"', '["invalid-token"]'])("warns on malformed disk state: %s", async (raw) => {
    const filePath = accountFilePath("account-invalid");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, raw, "utf-8");
    const store = await loadStore();

    expect(store.getContextToken("account-missing", "0")).toBeUndefined();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
    expect(store.getContextToken("account-invalid", "0")).toBeUndefined();
    expect(mocks.logger.warn).toHaveBeenCalledWith(expect.stringContaining("getContextToken: failed"));
    const warnings = mocks.logger.warn.mock.calls.flat().join(" ");
    expect(warnings).not.toContain("account-invalid");
    expect(warnings).not.toContain("invalid-token");

    writeAccountFile("account-invalid", { "0": "token-repaired" });
    expect(store.getContextToken("account-invalid", "0")).toBe("token-repaired");
  });

  it("redacts account-scoped paths from filesystem error logs", async () => {
    const store = await loadStore();
    const privatePayload = "private-filesystem-payload";
    const persistPath = accountFilePath("account-persist-error");
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => {
      throw new Error(`${privatePayload} ${persistPath}`);
    });

    store.setContextToken("account-persist-error", "user-persist", "token-persist");

    const restorePath = accountFilePath("account-restore-error");
    writeAccountFile("account-restore-error", { "User-Restore": "token-restore" });
    vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
      throw new Error(`${privatePayload} ${restorePath}`);
    });

    store.restoreContextTokens("account-restore-error");

    const clearPath = accountFilePath("account-clear-error");
    writeAccountFile("account-clear-error", { "user-clear": "token-clear" });
    vi.spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      throw new Error(`${privatePayload} ${clearPath}`);
    });

    expect(() => store.clearContextTokensForAccount("account-clear-error")).toThrow(
      "could not clear stored context tokens",
    );

    const warnings = mocks.logger.warn.mock.calls.flat().join(" ");
    expect(warnings.match(/<state-file>/g)).toHaveLength(3);
    expect(warnings).not.toContain("account-persist-error");
    expect(warnings).not.toContain("account-restore-error");
    expect(warnings).not.toContain("account-clear-error");
    expect(warnings).not.toContain(privatePayload);
  });
});

async function prepareColdOutbound(accountIds = ["account-a", "account-b"]) {
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
  const { registerWeixinAccountId, saveWeixinAccount } = await import("../auth/accounts.js");
  for (const id of accountIds) {
    registerWeixinAccountId(id);
    saveWeixinAccount(id, { token: `bot-token-${id}`, baseUrl: "https://api.example.test" });
  }
  writeAccountFile("account-b", { "User-Test@im.wechat": "context-b" });
  const { weixinPlugin } = await import("../channel.js");
  const { sendText, sendMedia } = weixinPlugin.outbound ?? {};
  if (!sendText || !sendMedia) throw new Error("Weixin outbound adapters are missing");
  return { sendText, sendMedia, fetch };
}

async function loadStore(): Promise<typeof import("./inbound.js")> {
  return import("./inbound.js");
}

function accountFilePath(accountId: string): string {
  return path.join(stateDir, "openclaw-weixin", "accounts", `${accountId}.context-tokens.json`);
}

function readAccountFile(accountId: string): Record<string, string> {
  return JSON.parse(fs.readFileSync(accountFilePath(accountId), "utf-8")) as Record<string, string>;
}

function writeAccountFile(accountId: string, tokens: Record<string, unknown>): void {
  const filePath = accountFilePath(accountId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(tokens), "utf-8");
}
