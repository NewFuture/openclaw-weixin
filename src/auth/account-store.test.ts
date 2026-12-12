import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const configMutationMocks = vi.hoisted(() => ({
  mutateConfigFile:
    vi.fn<(params: { base?: "runtime" | "source"; mutate: (draft: OpenClawConfig) => void }) => Promise<void>>(),
}));
const loggerMocks = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import {
  bindWeixinAccountAlias,
  clearStaleAccountsForUserId,
  clearWeixinAccount,
  listIndexedWeixinAccountIds,
  listWeixinAccountIds,
  loadConfigBotAgent,
  loadConfigRouteTag,
  loadWeixinAccount,
  migrateBoundAccountToAlias,
  persistWeixinLoginAccounts,
  registerWeixinAccountId,
  resolveAliasForPrimaryAccountId,
  resolveLoginAccountAlias,
  resolvePrimaryAccountId,
  resolvePublicAccountId,
  resolveWeixinAccount,
  saveWeixinAccount,
  triggerWeixinChannelReload,
} from "./accounts.js";
import { resolveFrameworkAllowFromPath } from "./pairing.js";

vi.mock("openclaw/plugin-sdk/config-mutation", () => configMutationMocks);

// Mock dependencies before importing module under test
vi.mock("../util/logger.js", () => ({
  logger: loggerMocks,
}));

// Use a temp directory for all fs operations
let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-store-test-"));
  vi.stubEnv("OPENCLAW_STATE_DIR", tmpDir);
  vi.stubEnv("OPENCLAW_OAUTH_DIR", path.join(tmpDir, "credentials"));
  vi.stubEnv("OPENCLAW_CONFIG", path.join(tmpDir, "openclaw.json"));
  vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(tmpDir, "openclaw.json"));
  configMutationMocks.mutateConfigFile.mockReset();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("raw channel config", () => {
  it("loads documented botAgent and numeric routeTag values", () => {
    const configPath = path.join(tmpDir, "openclaw.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        channels: {
          "openclaw-weixin": {
            botAgent: "MyBot/1.2.0",
            routeTag: 42,
          },
        },
      }),
    );
    const previousConfigPath = process.env.OPENCLAW_CONFIG;
    process.env.OPENCLAW_CONFIG = configPath;

    try {
      expect(loadConfigBotAgent()).toBe("MyBot/1.2.0");
      expect(loadConfigRouteTag()).toBe("42");
    } finally {
      if (previousConfigPath === undefined) {
        delete process.env.OPENCLAW_CONFIG;
      } else {
        process.env.OPENCLAW_CONFIG = previousConfigPath;
      }
    }
  });
});

describe("triggerWeixinChannelReload", () => {
  const timestamp = "2026-08-23T00:00:00.000Z";
  let sourceConfig: OpenClawConfig;
  let runtimeConfig: OpenClawConfig;
  let persistedConfig: OpenClawConfig | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(timestamp));
    sourceConfig = {};
    runtimeConfig = {};
    persistedConfig = undefined;
    configMutationMocks.mutateConfigFile.mockImplementation(async ({ base, mutate }) => {
      const draft = structuredClone(base === "runtime" ? runtimeConfig : sourceConfig);
      mutate(draft);
      persistedConfig = draft;
    });
  });

  it("preserves the latest source settings instead of writing a stale runtime snapshot", async () => {
    const current = {
      gateway: { port: 19001 },
      channels: {
        "openclaw-weixin": {
          botAgent: "MyBot/1.2.0",
          replyProgressMessages: false,
          blockStreaming: false,
          accounts: {
            "account-1": { enabled: false, routeTag: "route-current" },
            "account-2": { name: "Second account" },
          },
        },
        telegram: { enabled: false },
      },
    } satisfies OpenClawConfig;
    sourceConfig = current;
    runtimeConfig = {
      gateway: { port: 18789 },
      logging: { level: "debug" },
      channels: {
        "openclaw-weixin": { botAgent: "OldBot/1.0", replyProgressMessages: true },
        telegram: { enabled: true },
      },
    };

    await triggerWeixinChannelReload();

    expect(persistedConfig).toEqual({
      ...current,
      channels: {
        ...current.channels,
        "openclaw-weixin": {
          ...current.channels["openclaw-weixin"],
          channelConfigUpdatedAt: timestamp,
        },
      },
    });
    expect(configMutationMocks.mutateConfigFile).toHaveBeenCalledExactlyOnceWith({
      base: "source",
      afterWrite: { mode: "auto" },
      mutate: expect.any(Function),
    });
    expect(loggerMocks.info).toHaveBeenCalledOnce();
    expect(loggerMocks.warn).not.toHaveBeenCalled();
  });

  it.each<OpenClawConfig>([{}, { channels: { telegram: { enabled: false } } }])(
    "creates only the missing timestamp containers in %j",
    async (config) => {
      sourceConfig = config;

      await triggerWeixinChannelReload();

      expect(persistedConfig).toEqual({
        ...config,
        channels: {
          ...config.channels,
          "openclaw-weixin": { channelConfigUpdatedAt: timestamp },
        },
      });
      expect(configMutationMocks.mutateConfigFile).toHaveBeenCalledOnce();
    },
  );

  it("replaces the timestamp on each successful reload", async () => {
    sourceConfig = { channels: { "openclaw-weixin": { channelConfigUpdatedAt: "2026-08-22T00:00:00.000Z" } } };

    await triggerWeixinChannelReload();
    expect(persistedConfig?.channels?.["openclaw-weixin"]?.channelConfigUpdatedAt).toBe(timestamp);

    vi.setSystemTime(new Date("2026-08-23T00:01:00.000Z"));
    await triggerWeixinChannelReload();
    expect(persistedConfig?.channels?.["openclaw-weixin"]?.channelConfigUpdatedAt).toBe("2026-08-23T00:01:00.000Z");
    expect(configMutationMocks.mutateConfigFile).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["ENOENT", "Error(code=ENOENT)"],
    ["private-error-code", "Error"],
  ])("reports mutation failure with sanitized %s diagnostics and no fallback write", async (code, diagnostic) => {
    const secret = "synthetic-private-config-token";
    configMutationMocks.mutateConfigFile.mockRejectedValueOnce(Object.assign(new Error(secret), { code }));

    await expect(triggerWeixinChannelReload()).resolves.toBeUndefined();

    expect(loggerMocks.warn).toHaveBeenCalledExactlyOnceWith(
      `triggerWeixinChannelReload: failed to update config: ${diagnostic}`,
    );
    expect(loggerMocks.warn.mock.calls.flat().join(" ")).not.toContain(secret);
    expect(loggerMocks.info).not.toHaveBeenCalled();
    expect(persistedConfig).toBeUndefined();
  });

  it("keeps saved login credentials, aliases, and other accounts when mutation fails", async () => {
    persistWeixinLoginAccounts({
      botAccountId: "other-im-bot",
      token: "token-other",
      userId: "user-other",
    });
    persistWeixinLoginAccounts({
      botAccountId: "bot-im-bot",
      token: "token-current",
      userId: "user-current",
      requestedAccountId: "account-alias",
    });
    const savedAccount = loadWeixinAccount("bot-im-bot");
    const otherAccount = loadWeixinAccount("other-im-bot");
    const index = listIndexedWeixinAccountIds();
    configMutationMocks.mutateConfigFile.mockRejectedValueOnce(new Error("synthetic mutation failure"));

    await expect(triggerWeixinChannelReload()).resolves.toBeUndefined();

    expect(configMutationMocks.mutateConfigFile).toHaveBeenCalledOnce();
    expect(loadWeixinAccount("bot-im-bot")).toEqual(savedAccount);
    expect(savedAccount?.token).toBe("token-current");
    expect(loadWeixinAccount("other-im-bot")).toEqual(otherAccount);
    expect(listIndexedWeixinAccountIds()).toEqual(index);
    expect(resolvePrimaryAccountId("account-alias")).toBe("bot-im-bot");
    expect(loggerMocks.warn).toHaveBeenCalledOnce();
  });
});

describe("loadWeixinAccount", () => {
  it("returns null when no account file exists", () => {
    expect(loadWeixinAccount("nonexistent")).toBeNull();
  });

  it("loads account data from primary path", () => {
    const dir = path.join(tmpDir, "openclaw-weixin", "accounts");
    fs.mkdirSync(dir, { recursive: true });
    const data = { token: "tk", savedAt: "2024-01-01", baseUrl: "https://example.com" };
    fs.writeFileSync(path.join(dir, "myacc.json"), JSON.stringify(data));
    const result = loadWeixinAccount("myacc");
    expect(result).toEqual(data);
  });

  it("falls back to raw accountId (compat path) for -im-bot suffix", () => {
    const dir = path.join(tmpDir, "openclaw-weixin", "accounts");
    fs.mkdirSync(dir, { recursive: true });
    const data = { token: "old-token" };
    // Write at old raw ID path
    fs.writeFileSync(path.join(dir, "abc@im.bot.json"), JSON.stringify(data));
    const result = loadWeixinAccount("abc-im-bot");
    expect(result).toEqual(data);
  });

  it("falls back to legacy credentials path", () => {
    const legacyDir = path.join(tmpDir, "credentials", "openclaw-weixin");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "credentials.json"), JSON.stringify({ token: "legacy-tk" }));
    const result = loadWeixinAccount("some-acc");
    expect(result).toEqual({ token: "legacy-tk" });
  });

  it("returns null on corrupted file", () => {
    const dir = path.join(tmpDir, "openclaw-weixin", "accounts");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "bad.json"), "not json");
    expect(loadWeixinAccount("bad")).toBeNull();
  });
});

describe("saveWeixinAccount", () => {
  it("saves token and baseUrl", () => {
    saveWeixinAccount("acc1", { token: "tok", baseUrl: "https://api.example.com" });
    const data = loadWeixinAccount("acc1");
    expect(data?.token).toBe("tok");
    expect(data?.baseUrl).toBe("https://api.example.com");
    expect(data?.savedAt).toBeDefined();
  });

  it("merges with existing data", () => {
    saveWeixinAccount("acc3", { token: "tok1", baseUrl: "https://a.com" });
    saveWeixinAccount("acc3", { baseUrl: "https://b.com" });
    const data = loadWeixinAccount("acc3");
    expect(data?.token).toBe("tok1");
    expect(data?.baseUrl).toBe("https://b.com");
  });

  it("creates directory if it does not exist", () => {
    const accountsDir = path.join(tmpDir, "openclaw-weixin", "accounts");
    expect(fs.existsSync(accountsDir)).toBe(false);
    saveWeixinAccount("new-acc", { token: "tok" });
    expect(fs.existsSync(accountsDir)).toBe(true);
  });
});

describe("clearWeixinAccount", () => {
  it("removes all account-owned state files", () => {
    saveWeixinAccount("acc-del", { token: "tok" });
    const accountsDir = path.join(tmpDir, "openclaw-weixin", "accounts");
    const syncPath = path.join(accountsDir, "acc-del.sync.json");
    const contextPath = path.join(accountsDir, "acc-del.context-tokens.json");
    const allowFromPath = resolveFrameworkAllowFromPath("acc-del");
    fs.mkdirSync(path.dirname(allowFromPath), { recursive: true });
    fs.writeFileSync(syncPath, "{}");
    fs.writeFileSync(contextPath, "{}");
    fs.writeFileSync(allowFromPath, "{}");

    expect(loadWeixinAccount("acc-del")).not.toBeNull();
    clearWeixinAccount("acc-del");

    expect(loadWeixinAccount("acc-del")).toBeNull();
    expect(fs.existsSync(syncPath)).toBe(false);
    expect(fs.existsSync(contextPath)).toBe(false);
    expect(fs.existsSync(allowFromPath)).toBe(false);
  });

  it("does not throw when file does not exist", () => {
    expect(() => clearWeixinAccount("nonexistent")).not.toThrow();
  });
});

describe("clearStaleAccountsForUserId", () => {
  it("removes only older accounts linked to the same user", () => {
    saveWeixinAccount("account-current", {
      token: "token-current",
      userId: "user-shared",
    });
    saveWeixinAccount("account-stale", {
      token: "token-stale",
      userId: "user-shared",
    });
    saveWeixinAccount("account-other", {
      token: "token-other",
      userId: "user-other",
    });
    registerWeixinAccountId("account-current");
    registerWeixinAccountId("account-stale");
    registerWeixinAccountId("account-other");
    const clearContextTokens = vi.fn();

    clearStaleAccountsForUserId("account-current", "user-shared", clearContextTokens);

    expect(listIndexedWeixinAccountIds()).toEqual(["account-current", "account-other"]);
    expect(loadWeixinAccount("account-stale")).toBeNull();
    expect(loadWeixinAccount("account-current")).not.toBeNull();
    expect(clearContextTokens).toHaveBeenCalledOnce();
    expect(clearContextTokens).toHaveBeenCalledWith("account-stale");
  });

  it("keeps the primary when listed and removes other same-user accounts", () => {
    saveWeixinAccount("bot-im-bot", { token: "tok", userId: "user-a" });
    saveWeixinAccount("stale-im-bot", { token: "old", userId: "user-a" });
    registerWeixinAccountId("bot-im-bot");
    registerWeixinAccountId("stale-im-bot");

    clearStaleAccountsForUserId(["bot-im-bot"], "user-a");

    expect(listIndexedWeixinAccountIds()).toEqual(["bot-im-bot"]);
    expect(loadWeixinAccount("stale-im-bot")).toBeNull();
    expect(loadWeixinAccount("bot-im-bot")?.token).toBe("tok");
  });

  it("unbinds aliases for completed removals when a later stale account cannot be cleared", () => {
    for (const id of ["old-first", "old-second"]) {
      saveWeixinAccount(id, { token: `token-${id}`, userId: "test-owner" });
      registerWeixinAccountId(id);
      bindWeixinAccountAlias(`${id}-alias`, id);
    }
    const clearContextTokens = (id: string) => {
      if (id === "old-second") throw new Error("synthetic cleanup failure");
    };

    expect(() => clearStaleAccountsForUserId("account-current", "test-owner", clearContextTokens)).toThrow(
      "synthetic cleanup failure",
    );

    expect(listIndexedWeixinAccountIds()).toEqual(["old-second"]);
    expect(resolveAliasForPrimaryAccountId("old-first")).toBeNull();
    expect(resolvePrimaryAccountId("old-second-alias")).toBe("old-second");
    clearStaleAccountsForUserId("account-current", "test-owner");
    expect(resolveAliasForPrimaryAccountId("old-second")).toBeNull();
  });
});

describe("resolveLoginAccountAlias", () => {
  it("returns a stable human alias distinct from the bot id", () => {
    expect(resolveLoginAccountAlias("collin", "9ff4830b870e-im-bot")).toBe("collin");
  });

  it("returns null when alias matches the primary bot id", () => {
    expect(resolveLoginAccountAlias("9ff4830b870e-im-bot", "9ff4830b870e-im-bot")).toBeNull();
    expect(resolveLoginAccountAlias("9ff4830b870e@im.bot", "9ff4830b870e-im-bot")).toBeNull();
  });

  it("returns null for ephemeral UUID session keys", () => {
    expect(resolveLoginAccountAlias("550e8400-e29b-41d4-a716-446655440000", "bot-im-bot")).toBeNull();
  });

  it("returns null for the OpenClaw DEFAULT_ACCOUNT_ID sentinel", () => {
    expect(resolveLoginAccountAlias("default", "bot-im-bot")).toBeNull();
    expect(resolveLoginAccountAlias("Default", "bot-im-bot")).toBeNull();
  });
});

describe("persistWeixinLoginAccounts", () => {
  it("indexes only the bot id when no stable alias is requested", () => {
    const result = persistWeixinLoginAccounts({
      botAccountId: "abc@im.bot",
      token: "tok-1",
      baseUrl: "https://ilink.example.test",
      userId: "user-1@im.wechat",
    });

    expect(result).toEqual({
      primaryId: "abc-im-bot",
      aliasId: null,
      canonicalId: "abc-im-bot",
    });
    expect(listIndexedWeixinAccountIds()).toEqual(["abc-im-bot"]);
    expect(listWeixinAccountIds({})).toEqual(["abc-im-bot"]);
    expect(loadWeixinAccount("abc-im-bot")).toMatchObject({
      token: "tok-1",
      userId: "user-1@im.wechat",
    });
    expect(loadWeixinAccount("collin")).toBeNull();
  });

  it("treats host DEFAULT_ACCOUNT_ID as no alias and indexes only the bot id", () => {
    const result = persistWeixinLoginAccounts({
      botAccountId: "abc@im.bot",
      token: "tok-default",
      userId: "user-1@im.wechat",
      requestedAccountId: "default",
    });

    expect(result).toEqual({
      primaryId: "abc-im-bot",
      aliasId: null,
      canonicalId: "abc-im-bot",
    });
    expect(listIndexedWeixinAccountIds()).toEqual(["abc-im-bot"]);
    expect(loadWeixinAccount("default")).toBeNull();
  });

  it("indexes only the primary hash and stores a 1:1 alias mapping", () => {
    const result = persistWeixinLoginAccounts({
      botAccountId: "9ff4830b870e@im.bot",
      token: "tok-alias",
      baseUrl: "https://ilink.example.test",
      userId: "user-alias-synth@im.wechat",
      requestedAccountId: "collin",
    });

    expect(result).toEqual({
      primaryId: "9ff4830b870e-im-bot",
      aliasId: "collin",
      canonicalId: "9ff4830b870e-im-bot",
    });
    // Gateway monitors only the primary hash — never the alias.
    expect(listIndexedWeixinAccountIds()).toEqual(["9ff4830b870e-im-bot"]);
    expect(listWeixinAccountIds({})).toEqual(["9ff4830b870e-im-bot"]);
    expect(resolvePrimaryAccountId("collin")).toBe("9ff4830b870e-im-bot");
    expect(resolvePublicAccountId("9ff4830b870e-im-bot")).toBe("collin");
    expect(resolveAliasForPrimaryAccountId("9ff4830b870e-im-bot")).toBe("collin");
    expect(loadWeixinAccount("9ff4830b870e-im-bot")).toMatchObject({
      token: "tok-alias",
      userId: "user-alias-synth@im.wechat",
    });
    // Alias is logical only — no second credential / state namespace.
    expect(loadWeixinAccount("collin")).toBeNull();
  });

  it("publishes the primary index entry before clearing stale accounts", () => {
    saveWeixinAccount("old-im-bot", { token: "old", userId: "user-shared@im.wechat" });
    registerWeixinAccountId("old-im-bot");

    persistWeixinLoginAccounts({
      botAccountId: "new@im.bot",
      token: "fresh",
      userId: "user-shared@im.wechat",
      requestedAccountId: "staff",
    });

    expect(loadWeixinAccount("old-im-bot")).toBeNull();
    expect(loadWeixinAccount("staff")).toBeNull();
    expect(loadWeixinAccount("new-im-bot")?.token).toBe("fresh");
    expect(listIndexedWeixinAccountIds()).toEqual(["new-im-bot"]);
    expect(resolvePrimaryAccountId("staff")).toBe("new-im-bot");
  });

  it("leaves the previous index intact when publishing the primary id fails", () => {
    saveWeixinAccount("old-im-bot", { token: "old", userId: "user-shared@im.wechat" });
    registerWeixinAccountId("old-im-bot");
    const indexPath = path.join(tmpDir, "openclaw-weixin", "accounts.json");
    expect(listIndexedWeixinAccountIds()).toEqual(["old-im-bot"]);

    const originalRename = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === indexPath) {
        throw new Error("injected index replace failure");
      }
      originalRename(from, to);
    });

    expect(() =>
      persistWeixinLoginAccounts({
        botAccountId: "new@im.bot",
        token: "fresh",
        userId: "user-shared@im.wechat",
        requestedAccountId: "staff",
      }),
    ).toThrow(/injected index replace failure/);

    renameSpy.mockRestore();
    expect(listIndexedWeixinAccountIds()).toEqual(["old-im-bot"]);
    expect(loadWeixinAccount("old-im-bot")?.token).toBe("old");
  });

  it.each(["plan", "publication", "stale index", "stale alias", "stale credential"])(
    "resumes confirmed login after a %s write failure",
    (phase) => {
      saveWeixinAccount("old-im-bot", { token: "old", userId: "test-owner" });
      registerWeixinAccountId("old-im-bot");
      bindWeixinAccountAlias("old-alias", "old-im-bot");
      const state = path.join(tmpDir, "openclaw-weixin");
      const index = path.join(state, "accounts.json");
      const aliases = path.join(state, "account-aliases.json");
      const staleCredentials = path.join(state, "accounts", "old-im-bot.json");
      const read = fs.readFileSync.bind(fs);
      const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
        if (phase === "plan" && file === index) {
          throw Object.assign(new Error("synthetic index read failure"), { code: "EACCES" });
        }
        return read(file, options);
      });
      const rename = fs.renameSync.bind(fs);
      let indexWrites = 0;
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to === index) indexWrites++;
        if (
          (phase === "publication" && to === index && indexWrites === 1) ||
          (phase === "stale index" && to === index && indexWrites === 2) ||
          (phase === "stale alias" && to === aliases)
        ) {
          throw new Error("synthetic state write failure");
        }
        rename(from, to);
      });
      const unlink = fs.unlinkSync.bind(fs);
      const unlinkSpy = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
        if (phase === "stale credential" && file === staleCredentials) {
          throw Object.assign(new Error("synthetic state deletion failure"), { code: "EACCES" });
        }
        unlink(file);
      });

      try {
        expect(() =>
          persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "fresh", userId: "test-owner" }),
        ).toThrow();
        expect(loadWeixinAccount("new-im-bot")).toHaveProperty("pendingStaleAccountCleanup");
        if (phase === "publication") expect(listIndexedWeixinAccountIds()).toEqual(["old-im-bot"]);
      } finally {
        readSpy.mockRestore();
        renameSpy.mockRestore();
        unlinkSpy.mockRestore();
      }

      if (phase === "stale index") {
        expect(() => migrateBoundAccountToAlias({ requestedAccountId: "new-alias" })).toThrow("pending login cleanup");
        expect(resolveAliasForPrimaryAccountId("new-im-bot")).toBeNull();
        expect(loadWeixinAccount("new-im-bot")?.pendingStaleAccountCleanup?.staleAccounts).toEqual([
          { id: "old-im-bot", primaryId: "old-im-bot" },
        ]);
      }

      const recovered =
        phase === "stale alias"
          ? persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "refreshed", userId: "test-owner" })
          : migrateBoundAccountToAlias({ requestedAccountId: "default" });
      expect(recovered).toEqual({
        primaryId: "new-im-bot",
        aliasId: null,
        canonicalId: "new-im-bot",
      });
      expect(listIndexedWeixinAccountIds()).toEqual(["new-im-bot"]);
      expect(loadWeixinAccount("old-im-bot")).toBeNull();
      expect(resolveAliasForPrimaryAccountId("old-im-bot")).toBeNull();
      expect(loadWeixinAccount("new-im-bot")).not.toHaveProperty("pendingStaleAccountCleanup");
      if (phase === "stale index") {
        expect(migrateBoundAccountToAlias({ requestedAccountId: "new-alias" })?.primaryId).toBe("new-im-bot");
      }
    },
  );

  it("does not delete a recorded stale account that now has a different owner", () => {
    saveWeixinAccount("old-im-bot", { token: "old", userId: "test-owner" });
    registerWeixinAccountId("old-im-bot");
    const failClear = () => {
      throw new Error("synthetic context cleanup failure");
    };
    expect(() =>
      persistWeixinLoginAccounts({
        botAccountId: "new@im.bot",
        token: "new",
        userId: "test-owner",
        onClearContextTokens: failClear,
      }),
    ).toThrow("synthetic context cleanup failure");
    saveWeixinAccount("old-im-bot", { token: "replacement-token", userId: "different-owner" });

    expect(() => migrateBoundAccountToAlias({ requestedAccountId: "default" })).toThrow("owner");
    expect(listIndexedWeixinAccountIds()).toContain("old-im-bot");
    expect(loadWeixinAccount("old-im-bot")?.token).toBe("replacement-token");
    expect(loadWeixinAccount("new-im-bot")).toHaveProperty("pendingStaleAccountCleanup");

    persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "fresh", userId: "test-owner" });

    expect(loadWeixinAccount("old-im-bot")?.token).toBe("replacement-token");
    expect(loadWeixinAccount("new-im-bot")).not.toHaveProperty("pendingStaleAccountCleanup");
  });

  it("keeps a requested legacy alias with the same credential during cleanup", () => {
    saveWeixinAccount("test-alias", { token: "same-token", userId: "test-owner" });
    registerWeixinAccountId("test-alias");

    persistWeixinLoginAccounts({
      botAccountId: "new@im.bot",
      token: "same-token",
      userId: "test-owner",
      requestedAccountId: "test-alias",
    });

    expect(listIndexedWeixinAccountIds()).toEqual(["new-im-bot"]);
    expect(resolvePrimaryAccountId("test-alias")).toBe("new-im-bot");
    expect(loadWeixinAccount("test-alias")?.token).toBe("same-token");
  });

  it("replaces a malformed primary credential after QR confirmation", () => {
    saveWeixinAccount("new-im-bot", { token: "old" });
    const file = path.join(tmpDir, "openclaw-weixin", "accounts", "new-im-bot.json");
    fs.writeFileSync(file, "{invalid");

    persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "fresh", userId: "test-owner" });

    expect(loadWeixinAccount("new-im-bot")).toMatchObject({ token: "fresh", userId: "test-owner" });
  });

  it("keeps the previous credential snapshot when saving without a recovery plan fails", () => {
    saveWeixinAccount("account-current", { token: "previous" });
    const failRename = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw new Error("synthetic credential replacement failure");
    });
    try {
      expect(() => saveWeixinAccount("account-current", { token: "updated" })).toThrow(
        "synthetic credential replacement failure",
      );
    } finally {
      failRename.mockRestore();
    }

    expect(loadWeixinAccount("account-current")?.token).toBe("previous");
    expect(fs.readdirSync(path.join(tmpDir, "openclaw-weixin", "accounts"))).toEqual(["account-current.json"]);
  });

  it("does not overwrite a primary credential on a filesystem read failure", () => {
    saveWeixinAccount("new-im-bot", { token: "old" });
    const file = path.join(tmpDir, "openclaw-weixin", "accounts", "new-im-bot.json");
    const read = fs.readFileSync.bind(fs);
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((target, options) => {
      if (target === file) throw Object.assign(new Error(file), { code: "EACCES" });
      return read(target, options);
    });

    try {
      expect(() => persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "fresh" })).toThrow(
        /^weixin: could not read saved account data$/,
      );
    } finally {
      readSpy.mockRestore();
    }

    expect(loadWeixinAccount("new-im-bot")?.token).toBe("old");
    expect(listIndexedWeixinAccountIds()).toEqual([]);
    expect(loggerMocks.warn.mock.calls.flat().join(" ")).toContain("EACCES");
    expect(loggerMocks.warn.mock.calls.flat().join(" ")).not.toContain(file);
  });

  it("rejects an invalid recovery target on retry and replans after QR confirmation", () => {
    saveWeixinAccount("account-recovery", {
      token: "old",
      userId: "test-owner",
      pendingStaleAccountCleanup: { aliasId: null, staleAccounts: [{ id: "Invalid ID", primaryId: "old" }] },
    });

    expect(() => migrateBoundAccountToAlias({ requestedAccountId: "default" })).toThrow(
      "saved login recovery state is invalid",
    );
    expect(listIndexedWeixinAccountIds()).toEqual([]);

    persistWeixinLoginAccounts({ botAccountId: "account-recovery", token: "new", userId: "test-owner" });
    expect(loadWeixinAccount("account-recovery")?.token).toBe("new");
    expect(loadWeixinAccount("account-recovery")).not.toHaveProperty("pendingStaleAccountCleanup");
    expect(loggerMocks.warn.mock.calls.flat().join(" ")).not.toContain("Invalid ID");
  });

  it.each(["Invalid ID", null])(
    "does not replace an index with invalid entry %s when no owner is supplied",
    (invalid) => {
      saveWeixinAccount("account-old", { token: "old", userId: "test-owner" });
      const index = path.join(tmpDir, "openclaw-weixin", "accounts.json");
      const invalidIndex = JSON.stringify(["account-old", invalid]);
      fs.writeFileSync(index, invalidIndex);

      expect(() => persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "fresh" })).toThrow(
        "saved account index contains an invalid account id",
      );

      expect(fs.readFileSync(index, "utf8")).toBe(invalidIndex);
      expect(loadWeixinAccount("account-old")?.token).toBe("old");
      expect(loadWeixinAccount("new-im-bot")).toHaveProperty("pendingStaleAccountCleanup");
    },
  );

  it("does not let a malformed unrelated credential prevent a confirmed login or its retry", () => {
    saveWeixinAccount("account-unrelated", { token: "original" });
    registerWeixinAccountId("account-unrelated");
    const corrupt = path.join(tmpDir, "openclaw-weixin", "accounts", "account-unrelated.json");
    fs.writeFileSync(corrupt, "null");
    const index = path.join(tmpDir, "openclaw-weixin", "accounts.json");
    const rename = fs.renameSync.bind(fs);
    const failPublication = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === index) throw new Error("synthetic publication failure");
      rename(from, to);
    });

    try {
      expect(() =>
        persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "fresh", userId: "test-owner" }),
      ).toThrow("synthetic publication failure");
    } finally {
      failPublication.mockRestore();
    }

    expect(migrateBoundAccountToAlias({ requestedAccountId: "default" })?.primaryId).toBe("new-im-bot");
    expect(listIndexedWeixinAccountIds()).toEqual(["account-unrelated", "new-im-bot"]);
    expect(fs.readFileSync(corrupt, "utf8")).toBe("null");
    expect(loggerMocks.warn.mock.calls.flat().join(" ")).not.toContain(corrupt);
  });

  it("removes a same-owner legacy credential after publishing its normalized account index", () => {
    saveWeixinAccount("old@im.bot", { token: "old", userId: "test-owner" });
    registerWeixinAccountId("old@im.bot");

    persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "new", userId: "test-owner" });

    expect(listIndexedWeixinAccountIds()).toEqual(["new-im-bot"]);
    expect(loadWeixinAccount("old-im-bot")).toBeNull();
    expect(loadWeixinAccount("old@im.bot")).toBeNull();
  });

  it.each(["planned", "unplanned"] as const)(
    "preserves saved owner and %s cleanup targets when QR retry returns a blank userId",
    (mode) => {
      saveWeixinAccount("old-im-bot", { token: "old", userId: "test-owner" });
      registerWeixinAccountId("old-im-bot");
      saveWeixinAccount("new-im-bot", {
        token: "initial",
        userId: "test-owner",
        pendingStaleAccountCleanup: {
          aliasId: null,
          staleAccounts: mode === "planned" ? [{ id: "old-im-bot", primaryId: "old-im-bot" }] : undefined,
        },
      });

      persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "refreshed", userId: "   " });

      expect(listIndexedWeixinAccountIds()).toEqual(["new-im-bot"]);
      expect(loadWeixinAccount("old-im-bot")).toBeNull();
      expect(loadWeixinAccount("new-im-bot")).toMatchObject({ token: "refreshed", userId: "test-owner" });
      expect(loadWeixinAccount("new-im-bot")).not.toHaveProperty("pendingStaleAccountCleanup");
    },
  );

  it("persists a freshly confirmed token before replanning an existing cleanup fails", () => {
    saveWeixinAccount("old-im-bot", { token: "old", userId: "test-owner" });
    registerWeixinAccountId("old-im-bot");
    saveWeixinAccount("new-im-bot", {
      token: "stale-confirmed-token",
      userId: "test-owner",
      pendingStaleAccountCleanup: { aliasId: null, staleAccounts: [{ id: "old-im-bot", primaryId: "old-im-bot" }] },
    });
    const aliases = path.join(tmpDir, "openclaw-weixin", "account-aliases.json");
    fs.writeFileSync(aliases, "{}");
    const read = fs.readFileSync.bind(fs);
    const readSpy = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (file === aliases) throw Object.assign(new Error(aliases), { code: "EACCES" });
      return read(file, options);
    });

    try {
      expect(() =>
        persistWeixinLoginAccounts({
          botAccountId: "new@im.bot",
          token: "fresh-confirmed-token",
          userId: "test-owner",
        }),
      ).toThrow("account alias map");
    } finally {
      readSpy.mockRestore();
    }

    expect(loadWeixinAccount("new-im-bot")).toMatchObject({
      token: "fresh-confirmed-token",
      userId: "test-owner",
      pendingStaleAccountCleanup: { aliasId: null, staleAccounts: [{ id: "old-im-bot", primaryId: "old-im-bot" }] },
    });

    expect(migrateBoundAccountToAlias({ requestedAccountId: "default" })?.primaryId).toBe("new-im-bot");
    expect(loadWeixinAccount("new-im-bot")?.token).toBe("fresh-confirmed-token");
    expect(loadWeixinAccount("old-im-bot")).toBeNull();
    expect(listIndexedWeixinAccountIds()).toEqual(["new-im-bot"]);
  });

  it("cleans retained files of a bound legacy alias when removing its stale primary and preserves conflicting owners", () => {
    saveWeixinAccount("legacy-alias", { token: "tok-old", userId: "test-owner" });
    registerWeixinAccountId("legacy-alias");
    persistWeixinLoginAccounts({
      botAccountId: "old@im.bot",
      token: "tok-old",
      userId: "test-owner",
      requestedAccountId: "legacy-alias",
    });
    expect(loadWeixinAccount("legacy-alias")?.token).toBe("tok-old");

    const cleared: string[] = [];
    persistWeixinLoginAccounts({
      botAccountId: "new@im.bot",
      token: "tok-new",
      userId: "test-owner",
      onClearContextTokens: (id) => cleared.push(id),
    });

    expect(cleared).toContain("legacy-alias");
    expect(cleared).toContain("old-im-bot");
    expect(loadWeixinAccount("legacy-alias")).toBeNull();
    expect(loadWeixinAccount("old-im-bot")).toBeNull();
    expect(resolvePrimaryAccountId("legacy-alias")).toBe("legacy-alias");

    // Counterexample: a bound alias whose retained credential belongs to a different owner must not be deleted.
    saveWeixinAccount("other-alias", { token: "tok-other", userId: "other-owner" });
    bindWeixinAccountAlias("other-alias", "new-im-bot");
    expect(() =>
      persistWeixinLoginAccounts({ botAccountId: "third@im.bot", token: "tok-third", userId: "test-owner" }),
    ).toThrow("owner");
    expect(loadWeixinAccount("other-alias")?.token).toBe("tok-other");
  });

  it("rejects cleanup recovery when a recorded target is rebound to another primary", () => {
    saveWeixinAccount("legacy-target", { token: "tok-old", userId: "test-owner" });
    registerWeixinAccountId("legacy-target");
    saveWeixinAccount("other-primary", { token: "tok-other", userId: "other-owner" });
    registerWeixinAccountId("other-primary");
    expect(() =>
      persistWeixinLoginAccounts({
        botAccountId: "new@im.bot",
        token: "tok-new",
        userId: "test-owner",
        onClearContextTokens: () => {
          throw new Error("synthetic context cleanup failure");
        },
      }),
    ).toThrow("synthetic context cleanup failure");

    bindWeixinAccountAlias("legacy-target", "other-primary");
    const indexBeforeRetry = listIndexedWeixinAccountIds();

    expect(() => migrateBoundAccountToAlias({ requestedAccountId: "default" })).toThrow("bound to another primary");
    expect(loadWeixinAccount("legacy-target")?.token).toBe("tok-old");
    expect(loadWeixinAccount("other-primary")?.token).toBe("tok-other");
    expect(listIndexedWeixinAccountIds()).toEqual(indexBeforeRetry);
    expect(loadWeixinAccount("new-im-bot")).toHaveProperty("pendingStaleAccountCleanup");
  });

  it("removes a matching ownerless bound alias during cleanup and rejects a conflicting token", () => {
    saveWeixinAccount("old-im-bot", { token: "tok-old", userId: "test-owner" });
    registerWeixinAccountId("old-im-bot");
    saveWeixinAccount("ownerless-match", { token: "tok-old" });
    bindWeixinAccountAlias("ownerless-match", "old-im-bot");

    persistWeixinLoginAccounts({ botAccountId: "new@im.bot", token: "tok-new", userId: "test-owner" });

    expect(loadWeixinAccount("ownerless-match")).toBeNull();
    expect(loadWeixinAccount("old-im-bot")).toBeNull();
    expect(listIndexedWeixinAccountIds()).toEqual(["new-im-bot"]);
    expect(loadWeixinAccount("new-im-bot")).not.toHaveProperty("pendingStaleAccountCleanup");

    saveWeixinAccount("ownerless-conflict", { token: "tok-other-bot" });
    bindWeixinAccountAlias("ownerless-conflict", "new-im-bot");

    expect(() =>
      persistWeixinLoginAccounts({ botAccountId: "third@im.bot", token: "tok-third", userId: "test-owner" }),
    ).toThrow("credentials for another bot");
    expect(loadWeixinAccount("ownerless-conflict")?.token).toBe("tok-other-bot");
    expect(loadWeixinAccount("new-im-bot")?.token).toBe("tok-new");
    expect(listIndexedWeixinAccountIds()).toContain("new-im-bot");
    expect(loadWeixinAccount("third-im-bot")).toHaveProperty("pendingStaleAccountCleanup");
  });

  it("transfers unfinished cleanup targets from a stale primary before deleting it", () => {
    saveWeixinAccount("acct-a-im-bot", { token: "tok-a", userId: "test-owner" });
    registerWeixinAccountId("acct-a-im-bot");
    const indexPath = path.join(tmpDir, "openclaw-weixin", "accounts.json");
    const rename = fs.renameSync.bind(fs);
    let indexWrites = 0;
    const failUnregister = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === indexPath && ++indexWrites === 2) {
        throw new Error("synthetic unregister failure");
      }
      rename(from, to);
    });
    try {
      expect(() =>
        persistWeixinLoginAccounts({ botAccountId: "acct-b@im.bot", token: "tok-b", userId: "test-owner" }),
      ).toThrow("synthetic unregister failure");
    } finally {
      failUnregister.mockRestore();
    }

    // A's credentials were removed by B, leaving B's pending record as the only record of A.
    expect(loadWeixinAccount("acct-a-im-bot")).toBeNull();
    expect(listIndexedWeixinAccountIds()).toEqual(["acct-a-im-bot", "acct-b-im-bot"]);
    expect(loadWeixinAccount("acct-b-im-bot")?.pendingStaleAccountCleanup?.staleAccounts).toEqual([
      { id: "acct-a-im-bot", primaryId: "acct-a-im-bot" },
    ]);

    // C's fresh same-owner login must finish cleaning A before/with deleting B.
    persistWeixinLoginAccounts({ botAccountId: "acct-c@im.bot", token: "tok-c", userId: "test-owner" });

    expect(listIndexedWeixinAccountIds()).toEqual(["acct-c-im-bot"]);
    expect(loadWeixinAccount("acct-a-im-bot")).toBeNull();
    expect(loadWeixinAccount("acct-b-im-bot")).toBeNull();
    expect(loadWeixinAccount("acct-c-im-bot")).not.toHaveProperty("pendingStaleAccountCleanup");

    // Counterexample: if A was rebound to an unrelated primary before C logged in, C must not delete it.
    saveWeixinAccount("rebound-target", { token: "tok-rebound", userId: "other-owner" });
    saveWeixinAccount("other-primary", { token: "tok-other", userId: "other-owner" });
    registerWeixinAccountId("other-primary");
    bindWeixinAccountAlias("rebound-target", "other-primary");
    saveWeixinAccount("acct-c-im-bot", {
      token: "tok-c",
      userId: "test-owner",
      pendingStaleAccountCleanup: {
        aliasId: null,
        staleAccounts: [{ id: "rebound-target", primaryId: "rebound-target" }],
      },
    });
    persistWeixinLoginAccounts({ botAccountId: "acct-d@im.bot", token: "tok-d", userId: "test-owner" });
    expect(loadWeixinAccount("rebound-target")?.token).toBe("tok-rebound");
    expect(resolvePrimaryAccountId("rebound-target")).toBe("other-primary");
    expect(listIndexedWeixinAccountIds()).toEqual(["other-primary", "acct-d-im-bot"]);
  });

  it("keeps cleanup unresolved or retains targets when a requested alias fails validation or alias-map read", () => {
    saveWeixinAccount("old-alias", { token: "tok-old", userId: "test-owner" });
    registerWeixinAccountId("old-alias");

    // First login targeting an indexed same-owner account with a different token as alias must stay unresolved.
    expect(() =>
      persistWeixinLoginAccounts({
        botAccountId: "new@im.bot",
        token: "tok-new",
        userId: "test-owner",
        requestedAccountId: "old-alias",
      }),
    ).toThrow(/different bot/i);
    expect(loadWeixinAccount("new-im-bot")?.pendingStaleAccountCleanup).toEqual({
      aliasId: "old-alias",
      staleAccounts: undefined,
    });

    // Retry with an existing planned target named as alias: alias-map EACCES and token conflict must keep the target.
    saveWeixinAccount("new-im-bot", {
      token: "tok-new",
      userId: "test-owner",
      pendingStaleAccountCleanup: { aliasId: null, staleAccounts: [{ id: "old-alias", primaryId: "old-alias" }] },
    });
    const aliasesPath = path.join(tmpDir, "openclaw-weixin", "account-aliases.json");
    fs.writeFileSync(aliasesPath, "{}");
    const read = fs.readFileSync.bind(fs);
    const failAliasRead = vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
      if (file === aliasesPath) throw Object.assign(new Error(aliasesPath), { code: "EACCES" });
      return read(file, options);
    });
    try {
      expect(() =>
        persistWeixinLoginAccounts({
          botAccountId: "new@im.bot",
          token: "tok-refreshed",
          userId: "test-owner",
          requestedAccountId: "old-alias",
        }),
      ).toThrow("account alias map");
    } finally {
      failAliasRead.mockRestore();
    }
    expect(loadWeixinAccount("new-im-bot")?.pendingStaleAccountCleanup?.staleAccounts).toEqual([
      { id: "old-alias", primaryId: "old-alias" },
    ]);

    expect(() =>
      persistWeixinLoginAccounts({
        botAccountId: "new@im.bot",
        token: "tok-refreshed",
        userId: "test-owner",
        requestedAccountId: "old-alias",
      }),
    ).toThrow(/different bot/i);
    expect(loadWeixinAccount("new-im-bot")?.pendingStaleAccountCleanup?.staleAccounts).toEqual([
      { id: "old-alias", primaryId: "old-alias" },
    ]);
  });

  it("validates ownerless bound aliases against raw-ID primary files and legacy alias index entries", () => {
    // Raw-ID primary file only + ownerless bound alias with matching token.
    saveWeixinAccount("legacy@im.bot", { token: "tok-legacy", userId: "test-owner" });
    registerWeixinAccountId("legacy-im-bot");
    saveWeixinAccount("raw-bound-alias", { token: "tok-legacy" });
    bindWeixinAccountAlias("raw-bound-alias", "legacy-im-bot");

    persistWeixinLoginAccounts({ botAccountId: "fresh1@im.bot", token: "tok-fresh-1", userId: "test-owner" });

    expect(loadWeixinAccount("raw-bound-alias")).toBeNull();
    expect(loadWeixinAccount("legacy@im.bot")).toBeNull();
    expect(listIndexedWeixinAccountIds()).toEqual(["fresh1-im-bot"]);

    // Counterexample: shared legacy credentials.json must not satisfy ownerless alias validation.
    const legacyDir = path.join(tmpDir, "credentials", "openclaw-weixin");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "credentials.json"), '{"token":"tok-shared"}');
    saveWeixinAccount("shared-alias", { token: "tok-shared" });
    bindWeixinAccountAlias("shared-alias", "fresh1-im-bot");
    expect(() =>
      persistWeixinLoginAccounts({ botAccountId: "fresh2@im.bot", token: "tok-fresh-2", userId: "test-owner" }),
    ).toThrow("credentials for another bot");
    expect(loadWeixinAccount("shared-alias")?.token).toBe("tok-shared");
    fs.rmSync(legacyDir, { recursive: true, force: true });
    clearWeixinAccount("shared-alias");

    // Legacy index still contains the bound ownerless alias itself as target.id.
    saveWeixinAccount("old2-im-bot", { token: "tok-old2", userId: "test-owner" });
    saveWeixinAccount("indexed-alias", { token: "tok-old2" });
    bindWeixinAccountAlias("indexed-alias", "old2-im-bot");
    fs.writeFileSync(path.join(tmpDir, "openclaw-weixin", "accounts.json"), JSON.stringify(["indexed-alias"]));

    persistWeixinLoginAccounts({ botAccountId: "fresh3@im.bot", token: "tok-fresh-3", userId: "test-owner" });

    expect(loadWeixinAccount("indexed-alias")).toBeNull();
    expect(loadWeixinAccount("old2-im-bot")).toBeNull();
    expect(listIndexedWeixinAccountIds()).toEqual(["fresh3-im-bot"]);
  });

  it("resolves credentials and config through the alias without renaming the primary", () => {
    persistWeixinLoginAccounts({
      botAccountId: "bot@im.bot",
      token: "tok-resolve",
      userId: "user-resolve@im.wechat",
      requestedAccountId: "leader",
    });

    const resolved = resolveWeixinAccount(
      {
        channels: {
          "openclaw-weixin": {
            accounts: {
              leader: {
                name: "Leader Desk",
                enabled: false,
                cdnBaseUrl: "https://cdn.example.test",
              },
            },
          },
        },
      },
      "leader",
    );

    expect(resolved).toMatchObject({
      accountId: "leader",
      primaryId: "bot-im-bot",
      aliasId: "leader",
      configured: true,
      cdnBaseUrl: "https://cdn.example.test",
      enabled: false,
      name: "Leader Desk",
      token: "tok-resolve",
    });
  });

  it("rejects persist when a leftover alias credential belongs to another bot", () => {
    saveWeixinAccount("leader", { token: "tok-other", userId: "user-other@im.wechat" });

    expect(() =>
      persistWeixinLoginAccounts({
        botAccountId: "bot@im.bot",
        token: "tok-fresh",
        userId: "user-fresh@im.wechat",
        requestedAccountId: "leader",
      }),
    ).toThrow(/different bot/i);

    expect(loadWeixinAccount("leader")?.token).toBe("tok-other");
    expect(resolveAliasForPrimaryAccountId("bot-im-bot")).toBeNull();

    persistWeixinLoginAccounts({ botAccountId: "bot@im.bot", token: "tok-fresh", userId: "user-fresh@im.wechat" });
    expect(listIndexedWeixinAccountIds()).toEqual(["bot-im-bot"]);
    expect(resolveAliasForPrimaryAccountId("bot-im-bot")).toBeNull();
    expect(loadWeixinAccount("leader")?.token).toBe("tok-other");
  });
});

describe("migrateBoundAccountToAlias", () => {
  it("distinguishes a missing recovery directory from an inaccessible one", () => {
    const recover = () => migrateBoundAccountToAlias({ requestedAccountId: "default" });
    expect(recover()).toBeNull();
    const dir = path.join(tmpDir, "openclaw-weixin", "accounts");
    const read = vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => {
      throw Object.assign(new Error(dir), { code: "EACCES" });
    });
    try {
      expect(recover).toThrow(/^weixin: could not check for a pending login$/);
    } finally {
      read.mockRestore();
    }
    expect(loggerMocks.warn.mock.calls.flat().join(" ")).toContain("EACCES");
    expect(loggerMocks.warn.mock.calls.flat().join(" ")).not.toContain(dir);
  });

  it("returns null when no stable alias was requested", () => {
    saveWeixinAccount("hash-im-bot", { token: "tok", userId: "user-a@im.wechat" });
    registerWeixinAccountId("hash-im-bot");
    expect(migrateBoundAccountToAlias({ requestedAccountId: "default" })).toBeNull();
    expect(migrateBoundAccountToAlias({})).toBeNull();
    expect(listIndexedWeixinAccountIds()).toEqual(["hash-im-bot"]);
  });

  it("does not guess between pending cleanup targets when an already-connected login has no account", () => {
    for (const id of ["account-first", "account-second"]) {
      saveWeixinAccount(id, {
        token: `token-${id}`,
        userId: `owner-${id}`,
        pendingStaleAccountCleanup: { aliasId: null, staleAccounts: [] },
      });
    }

    expect(() => migrateBoundAccountToAlias({ requestedAccountId: "default" })).toThrow("multiple accounts");
    expect(listIndexedWeixinAccountIds()).toEqual([]);
    expect(loadWeixinAccount("account-first")).toHaveProperty("pendingStaleAccountCleanup");
    expect(loadWeixinAccount("account-second")).toHaveProperty("pendingStaleAccountCleanup");
  });

  it("resumes a requested primary without scanning an unrelated corrupt account", () => {
    saveWeixinAccount("account-recovery", {
      token: "recover",
      pendingStaleAccountCleanup: { aliasId: null, staleAccounts: [] },
    });
    const corrupt = path.join(tmpDir, "openclaw-weixin", "accounts", "account-unrelated.json");
    fs.writeFileSync(corrupt, "{invalid");

    expect(migrateBoundAccountToAlias({ requestedAccountId: "account-recovery" })?.primaryId).toBe("account-recovery");
    expect(listIndexedWeixinAccountIds()).toEqual(["account-recovery"]);
    expect(fs.readFileSync(corrupt, "utf8")).toBe("{invalid");
  });

  it("retries cleanup when a newly bound alias had a tokenless stale peer", () => {
    saveWeixinAccount("account-current", { token: "current", userId: "test-owner" });
    saveWeixinAccount("account-stale", { userId: "test-owner" });
    registerWeixinAccountId("account-current");
    registerWeixinAccountId("account-stale");
    const clearContextTokens = vi.fn().mockImplementationOnce(() => {
      throw new Error("synthetic context cleanup failure");
    });
    const options = { requestedAccountId: "test-alias", onClearContextTokens: clearContextTokens };

    expect(() => migrateBoundAccountToAlias(options)).toThrow("synthetic context cleanup failure");
    expect(resolvePrimaryAccountId("test-alias")).toBe("account-current");
    expect(loadWeixinAccount("account-current")).toHaveProperty("pendingStaleAccountCleanup");
    expect(migrateBoundAccountToAlias(options)?.primaryId).toBe("account-current");
    expect(listIndexedWeixinAccountIds()).toEqual(["account-current"]);
    expect(loadWeixinAccount("account-stale")).toBeNull();
  });

  it("binds an unambiguous hash-only account to the requested alias without reindexing", () => {
    saveWeixinAccount("hash-im-bot", {
      token: "tok",
      baseUrl: "https://ilink.example.test",
      userId: "user-a@im.wechat",
    });
    registerWeixinAccountId("hash-im-bot");

    const result = migrateBoundAccountToAlias({ requestedAccountId: "leader" });

    expect(result).toEqual({
      primaryId: "hash-im-bot",
      aliasId: "leader",
      canonicalId: "hash-im-bot",
    });
    expect(listIndexedWeixinAccountIds()).toEqual(["hash-im-bot"]);
    expect(resolvePrimaryAccountId("leader")).toBe("hash-im-bot");
    expect(loadWeixinAccount("leader")).toBeNull();
    expect(loadWeixinAccount("hash-im-bot")?.token).toBe("tok");
  });

  it("is a no-op success when the alias mapping already points at the primary", () => {
    saveWeixinAccount("hash-im-bot", { token: "tok", userId: "user-a@im.wechat" });
    registerWeixinAccountId("hash-im-bot");
    persistWeixinLoginAccounts({
      botAccountId: "hash@im.bot",
      token: "tok",
      userId: "user-a@im.wechat",
      requestedAccountId: "leader",
    });

    const result = migrateBoundAccountToAlias({ requestedAccountId: "leader" });

    expect(result).toEqual({
      primaryId: "hash-im-bot",
      aliasId: "leader",
      canonicalId: "hash-im-bot",
    });
    expect(listIndexedWeixinAccountIds()).toEqual(["hash-im-bot"]);
  });

  it("fails with an actionable error when multiple bound accounts are ambiguous", () => {
    saveWeixinAccount("a-im-bot", { token: "tok-a", userId: "user-a@im.wechat" });
    saveWeixinAccount("b-im-bot", { token: "tok-b", userId: "user-b@im.wechat" });
    registerWeixinAccountId("a-im-bot");
    registerWeixinAccountId("b-im-bot");

    expect(() => migrateBoundAccountToAlias({ requestedAccountId: "leader" })).toThrow(/ambiguous|multiple/i);
    expect(listIndexedWeixinAccountIds()).toEqual(["a-im-bot", "b-im-bot"]);
  });

  it("is a no-op when re-login requests the existing primary hash", () => {
    saveWeixinAccount("hash-im-bot", { token: "tok", userId: "user-a@im.wechat" });
    registerWeixinAccountId("hash-im-bot");

    expect(migrateBoundAccountToAlias({ requestedAccountId: "hash-im-bot" })).toBeNull();
    expect(migrateBoundAccountToAlias({ requestedAccountId: "hash@im.bot" })).toBeNull();
    expect(listIndexedWeixinAccountIds()).toEqual(["hash-im-bot"]);
    expect(resolveAliasForPrimaryAccountId("hash-im-bot")).toBeNull();
  });

  it("rejects binding when a leftover alias credential belongs to another bot", () => {
    saveWeixinAccount("hash-im-bot", { token: "tok-new", userId: "user-b@im.wechat" });
    saveWeixinAccount("leader", { token: "tok-old", userId: "user-a@im.wechat" });
    registerWeixinAccountId("hash-im-bot");

    expect(() => migrateBoundAccountToAlias({ requestedAccountId: "leader" })).toThrow(/different bot/i);
    expect(listIndexedWeixinAccountIds()).toEqual(["hash-im-bot"]);
    expect(resolveAliasForPrimaryAccountId("hash-im-bot")).toBeNull();
    // State namespaces must stay put — no adopt/move.
    expect(loadWeixinAccount("leader")?.token).toBe("tok-old");
    expect(loadWeixinAccount("hash-im-bot")?.token).toBe("tok-new");
  });
});
