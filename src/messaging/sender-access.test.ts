import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { saveWeixinAccount } from "../auth/accounts.js";
import { registerUserInFrameworkStore } from "../auth/pairing.js";

import {
  commandOwnerAllowFromForHost,
  droppedFromLegacyOutcome,
  isMissingSdkSubpath,
  resolveWeixinSenderAccess,
  senderAccessFromIngress,
} from "./sender-access.js";

describe("sender access host boundary", () => {
  it("drops only the legacy disabled and unauthorized outcomes", () => {
    expect(droppedFromLegacyOutcome("disabled")).toBe(true);
    expect(droppedFromLegacyOutcome("unauthorized")).toBe(true);
    expect(droppedFromLegacyOutcome("allowed")).toBe(false);
  });

  it("drops non-allow ingress decisions without treating an allowed sender as unauthorized", () => {
    const allowed = senderAccessFromIngress({
      ingress: { decision: "allow" },
      commandAccess: { authorized: false },
    } as never);
    expect(allowed).toEqual({ dropped: false, commandAuthorized: false });
    expect(
      senderAccessFromIngress({
        ingress: { decision: "allow" },
        commandAccess: { authorized: true },
      } as never),
    ).toEqual({ dropped: false, commandAuthorized: true });
    expect(
      senderAccessFromIngress({
        ingress: { decision: "block" },
        commandAccess: { authorized: true },
      } as never).dropped,
    ).toBe(true);
    expect(
      senderAccessFromIngress({
        ingress: { decision: "pairing" },
        commandAccess: { authorized: false },
      } as never).dropped,
    ).toBe(true);
  });

  it("recognizes a removed SDK subpath without treating other import failures as compatible", () => {
    expect(isMissingSdkSubpath(Object.assign(new Error("missing"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" }))).toBe(
      true,
    );
    expect(isMissingSdkSubpath(Object.assign(new Error("missing"), { code: "ERR_MODULE_NOT_FOUND" }))).toBe(true);
    expect(isMissingSdkSubpath(Object.assign(new Error("broken"), { code: "ERR_INVALID_ARG_TYPE" }))).toBe(false);
    expect(isMissingSdkSubpath(new Error("broken"))).toBe(false);
    expect(isMissingSdkSubpath("missing")).toBe(false);
  });

  it("keeps the legacy command-auth result and does not call ingress", async () => {
    const resolveIngress = vi.fn();
    const resolveSenderCommandAuthorizationWithRuntime = vi.fn(async () => ({
      senderAllowedForCommands: true,
      commandAuthorized: true,
    }));
    const resolveDirectDmAuthorizationOutcome = vi.fn(() => "allowed" as const);

    await expect(
      resolveWeixinSenderAccess(
        {
          accountId: "account-test",
          senderId: "user-test",
          rawBody: "hello",
          config: {},
          commands: {
            shouldComputeCommandAuthorized: () => true,
          },
        },
        {
          loadLegacy: async () => ({
            resolveDirectDmAuthorizationOutcome,
            resolveSenderCommandAuthorizationWithRuntime,
          }),
          resolveIngress,
        },
      ),
    ).resolves.toEqual({ dropped: false, commandAuthorized: true });
    expect(resolveIngress).not.toHaveBeenCalled();
  });

  it("drops a legacy unauthorized sender instead of treating every legacy result as allowed", async () => {
    const access = await resolveWeixinSenderAccess(
      {
        accountId: "account-test",
        senderId: "user-test",
        rawBody: "hello",
        config: {},
        commands: { shouldComputeCommandAuthorized: () => false },
      },
      {
        loadLegacy: async () => ({
          resolveDirectDmAuthorizationOutcome: () => "unauthorized",
          resolveSenderCommandAuthorizationWithRuntime: async () => ({ senderAllowedForCommands: false }),
        }),
        resolveIngress: vi.fn(),
      },
    );

    expect(access).toEqual({ dropped: true, commandAuthorized: false });
  });

  it("uses ingress when the legacy subpath is gone and still admits an allowed sender", async () => {
    const resolveIngress = vi.fn(async () => ({
      ingress: { decision: "allow" },
      commandAccess: { authorized: true },
    }));

    await expect(
      resolveWeixinSenderAccess(
        {
          accountId: "account-test",
          senderId: "user-allowed",
          rawBody: "/help",
          config: {},
          readAllowFromStore: async () => ["user-allowed"],
        },
        { loadLegacy: async () => null, resolveIngress: resolveIngress as never },
      ),
    ).resolves.toEqual({ dropped: false, commandAuthorized: true });
    expect(resolveIngress).toHaveBeenCalledWith(
      expect.objectContaining({
        channelId: "openclaw-weixin",
        accountId: "account-test",
        subject: { stableId: "user-allowed" },
        allowFrom: [],
        command: { allowTextCommands: true, hasControlCommand: true },
      }),
    );
  });

  it("uses host command detection for inline commands and abort triggers, not only a leading slash", async () => {
    const resolveIngress = vi.fn(async (input: { command?: unknown }) => {
      void input;
      return {
        ingress: { decision: "allow" as const },
        commandAccess: { authorized: true },
      };
    });
    const detection = {
      shouldComputeCommandAuthorized: (text: string) => text !== "hello",
      isControlCommandMessage: (text: string) => text === "stop",
    };

    await resolveWeixinSenderAccess(
      {
        accountId: "account-test",
        senderId: "user-allowed",
        rawBody: "hello /status",
        config: {},
        readAllowFromStore: async () => ["user-allowed"],
      },
      {
        loadLegacy: async () => null,
        loadCommandDetection: async () => detection,
        resolveIngress: resolveIngress as never,
      },
    );
    await resolveWeixinSenderAccess(
      {
        accountId: "account-test",
        senderId: "user-allowed",
        rawBody: "stop",
        config: {},
        readAllowFromStore: async () => ["user-allowed"],
      },
      {
        loadLegacy: async () => null,
        loadCommandDetection: async () => detection,
        resolveIngress: resolveIngress as never,
      },
    );
    await resolveWeixinSenderAccess(
      {
        accountId: "account-test",
        senderId: "user-allowed",
        rawBody: "hello",
        config: {},
        readAllowFromStore: async () => ["user-allowed"],
      },
      {
        loadLegacy: async () => null,
        loadCommandDetection: async () => detection,
        resolveIngress: resolveIngress as never,
      },
    );

    expect(resolveIngress).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        command: { allowTextCommands: true, hasControlCommand: false },
      }),
    );
    expect(resolveIngress).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        command: { allowTextCommands: true, hasControlCommand: true },
      }),
    );
    expect(resolveIngress.mock.calls[2]?.[0]).not.toHaveProperty("command");
  });

  it("requires a listed sender on the legacy path, even when the store is empty", async () => {
    const resolveAccess = (allowFrom: string[]) =>
      resolveWeixinSenderAccess(
        {
          accountId: "account-test",
          senderId: "user-allowed",
          rawBody: "hello",
          config: {},
          commands: { shouldComputeCommandAuthorized: () => false },
          readAllowFromStore: async () => allowFrom,
        },
        {
          loadLegacy: async () => ({
            resolveSenderCommandAuthorizationWithRuntime: async ({
              senderId,
              isSenderAllowed,
              readAllowFromStore,
            }) => ({
              senderAllowedForCommands: isSenderAllowed(senderId, await readAllowFromStore()),
            }),
            resolveDirectDmAuthorizationOutcome: ({ senderAllowedForCommands }) =>
              senderAllowedForCommands ? "allowed" : "unauthorized",
          }),
        },
      );

    await expect(resolveAccess([])).resolves.toEqual({ dropped: true, commandAuthorized: false });
    await expect(resolveAccess(["user-other"])).resolves.toEqual({ dropped: true, commandAuthorized: false });
    await expect(resolveAccess(["user-allowed"])).resolves.toEqual({ dropped: false, commandAuthorized: false });
  });

  it("uses the saved owner only when that account has no paired senders", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "weixin-sender-access-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_OAUTH_DIR", path.join(stateDir, "credentials"));
    try {
      saveWeixinAccount("account-with-owner", { userId: "user-owner" });
      saveWeixinAccount("account-without-owner", { token: "synthetic-token" });
      const resolveAccess = (accountId: string, senderId: string) =>
        resolveWeixinSenderAccess(
          { accountId, senderId, rawBody: "hello", config: {} },
          { loadLegacy: async () => null },
        );

      expect((await resolveAccess("account-with-owner", "user-owner")).dropped).toBe(false);
      expect((await resolveAccess("account-without-owner", "user-owner")).dropped).toBe(true);

      await registerUserInFrameworkStore({ accountId: "account-with-owner", userId: "user-paired" });
      expect((await resolveAccess("account-with-owner", "user-paired")).dropped).toBe(false);
      expect((await resolveAccess("account-with-owner", "user-owner")).dropped).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("passes a restrictive command owner list only for messages the host treats as commands", async () => {
    const resolveIngress = vi.fn(async () => ({
      ingress: { decision: "block" },
      commandAccess: { authorized: false },
    }));
    const detection = {
      shouldComputeCommandAuthorized: (text: string) => text.startsWith("/"),
      isControlCommandMessage: (text: string) => text.startsWith("/"),
    };
    const config = { commands: { ownerAllowFrom: ["user-owner"] } };

    await resolveWeixinSenderAccess(
      {
        accountId: "account-test",
        senderId: "user-allowed",
        rawBody: "/help",
        config,
        readAllowFromStore: async () => ["user-allowed"],
      },
      {
        loadLegacy: async () => null,
        loadCommandDetection: async () => detection,
        resolveIngress: resolveIngress as never,
      },
    );

    expect(resolveIngress).toHaveBeenCalledWith(
      expect.objectContaining({
        command: {
          allowTextCommands: true,
          hasControlCommand: true,
          commandOwnerAllowFrom: ["user-owner"],
        },
      }),
    );
    expect(
      commandOwnerAllowFromForHost(
        {
          commands: { allowFrom: { "*": ["user-a"], "openclaw-weixin": ["user-b"] }, ownerAllowFrom: ["user-a"] },
        },
        "account-test",
      ),
    ).toEqual([]);
    expect(commandOwnerAllowFromForHost({}, "account-test")).toBeUndefined();
  });

  it("drops an ingress block without calling a missing legacy helper", async () => {
    const access = await resolveWeixinSenderAccess(
      {
        accountId: "account-test",
        senderId: "user-blocked",
        rawBody: "hello",
        config: {},
        readAllowFromStore: async () => ["user-allowed"],
      },
      {
        loadLegacy: async () => null,
        resolveIngress: (async () => ({
          ingress: { decision: "block" },
          commandAccess: { authorized: false },
        })) as never,
      },
    );

    expect(access.dropped).toBe(true);
  });

  it("rethrows a legacy loader failure that is not a removed subpath", async () => {
    const resolveIngress = vi.fn();
    await expect(
      resolveWeixinSenderAccess(
        {
          accountId: "account-test",
          senderId: "user-test",
          rawBody: "hello",
          config: {},
        },
        {
          loadLegacy: async () => {
            throw Object.assign(new Error("sdk import failed"), { code: "ERR_INVALID_ARG_TYPE" });
          },
          resolveIngress,
        },
      ),
    ).rejects.toThrow("sdk import failed");
    expect(resolveIngress).not.toHaveBeenCalled();
  });

  it("keeps command authorization distinct from direct-message admission on the installed host", async () => {
    const { shouldComputeCommandAuthorized } = await import("openclaw/plugin-sdk/command-detection");
    const base = {
      accountId: "account-test",
      config: {},
      readAllowFromStore: async () => ["user-allowed"],
    };
    const listed = (rawBody: string) =>
      resolveWeixinSenderAccess({ ...base, senderId: "user-allowed", rawBody }, { loadLegacy: async () => null });
    const unlisted = await resolveWeixinSenderAccess(
      { ...base, senderId: "user-blocked", rawBody: "/help" },
      { loadLegacy: async () => null },
    );
    const emptyStore = await resolveWeixinSenderAccess(
      {
        accountId: "account-test",
        senderId: "user-token-only",
        rawBody: "hello",
        config: {},
        readAllowFromStore: async () => [],
      },
      { loadLegacy: async () => null },
    );
    const emptyStoreCommand = await resolveWeixinSenderAccess(
      {
        accountId: "account-test",
        senderId: "user-token-only",
        rawBody: "/help",
        config: {},
        readAllowFromStore: async () => [],
      },
      { loadLegacy: async () => null },
    );
    const emptyStoreRestricted = await resolveWeixinSenderAccess(
      {
        accountId: "account-test",
        senderId: "user-token-only",
        rawBody: "/help",
        config: { commands: { ownerAllowFrom: ["user-owner"] } },
        readAllowFromStore: async () => [],
      },
      { loadLegacy: async () => null },
    );
    const restricted = await resolveWeixinSenderAccess(
      {
        ...base,
        senderId: "user-allowed",
        rawBody: "/help",
        config: { commands: { ownerAllowFrom: ["user-owner"] } },
      },
      { loadLegacy: async () => null },
    );

    await expect(listed("hello")).resolves.toEqual({ dropped: false, commandAuthorized: false });
    await expect(listed("/help")).resolves.toEqual({ dropped: false, commandAuthorized: true });
    await expect(listed("hello /status")).resolves.toEqual({ dropped: false, commandAuthorized: true });
    await expect(listed("/stop")).resolves.toEqual({ dropped: false, commandAuthorized: true });
    await expect(listed("stop")).resolves.toEqual({
      dropped: false,
      commandAuthorized: shouldComputeCommandAuthorized("stop", base.config),
    });
    expect(unlisted).toEqual({ dropped: true, commandAuthorized: false });
    expect(emptyStore).toEqual({ dropped: true, commandAuthorized: false });
    expect(emptyStoreCommand).toEqual({ dropped: true, commandAuthorized: false });
    expect(emptyStoreRestricted).toEqual({ dropped: true, commandAuthorized: false });
    expect(restricted).toEqual({ dropped: true, commandAuthorized: false });
  });

  it.each(["/exec", "/exec ask=always"])(
    "admits a paired prefixed owner for %s on the installed host",
    async (rawBody) => {
      await expect(
        resolveWeixinSenderAccess(
          {
            accountId: "account-test",
            senderId: "user-owner",
            rawBody,
            config: { commands: { ownerAllowFrom: ["openclaw-weixin:user-owner"] } },
            readAllowFromStore: async () => ["user-owner"],
          },
          { loadLegacy: async () => null },
        ),
      ).resolves.toEqual({ dropped: false, commandAuthorized: true });
    },
  );

  it.each<{ owner: string; allowFrom: Record<string, string[]> | undefined; authorized: boolean }>([
    { owner: "user-owner", allowFrom: undefined, authorized: true },
    { owner: " user-owner ", allowFrom: { "openclaw-weixin": [" user-owner "] }, authorized: true },
    { owner: " user-owner ", allowFrom: { "openclaw-weixin": ["user-owner"] }, authorized: false },
    { owner: " OPENCLAW-WEIXIN: user-owner ", allowFrom: undefined, authorized: true },
    { owner: "openclaw-wechat:user-owner", allowFrom: undefined, authorized: true },
    { owner: "openclaw-wechat:*", allowFrom: undefined, authorized: false },
    { owner: "account:openclaw-weixin:ACCOUNT-TEST:user-owner", allowFrom: undefined, authorized: true },
    { owner: "account:openclaw-weixin:account-other:user-owner", allowFrom: undefined, authorized: false },
    { owner: "account:openclaw-unrelated:account-test:user-owner", allowFrom: undefined, authorized: false },
    { owner: "account:openclaw-weixin:account-test:*", allowFrom: undefined, authorized: false },
    { owner: "openclaw-weixin:user-owner", allowFrom: { "*": ["user-owner"] }, authorized: true },
    { owner: "user-owner", allowFrom: { "openclaw-weixin": ["openclaw-weixin:user-owner"] }, authorized: false },
    {
      owner: "openclaw-weixin:user-owner",
      allowFrom: { "*": ["user-other"], "openclaw-weixin": ["user-owner"] },
      authorized: true,
    },
    {
      owner: "openclaw-weixin:user-owner",
      allowFrom: { "*": ["user-owner"], "openclaw-weixin": ["user-other"] },
      authorized: false,
    },
    { owner: "openclaw-weixin:user-owner", allowFrom: { "openclaw-weixin": [] }, authorized: false },
    { owner: "openclaw-weixin:user-owner", allowFrom: { "*": ["*"] }, authorized: false },
    { owner: "openclaw-weixin:user-other", allowFrom: undefined, authorized: false },
    { owner: "openclaw-unrelated:user-owner", allowFrom: undefined, authorized: false },
    { owner: "openclaw-weixin:User-Owner", allowFrom: undefined, authorized: false },
    { owner: "openclaw-weixin:", allowFrom: undefined, authorized: false },
    { owner: "openclaw-weixin:*", allowFrom: undefined, authorized: false },
    { owner: "*", allowFrom: undefined, authorized: true },
  ])("preserves command restrictions for $owner with $allowFrom", async ({ owner, allowFrom, authorized }) => {
    await expect(
      resolveWeixinSenderAccess(
        {
          accountId: "account-test",
          senderId: "user-owner",
          rawBody: "/exec",
          config: { commands: { ownerAllowFrom: [owner], allowFrom } },
          readAllowFromStore: async () => ["user-owner"],
        },
        { loadLegacy: async () => null },
      ),
    ).resolves.toEqual({ dropped: !authorized, commandAuthorized: authorized });
  });

  it("keeps ordinary chat from a paired non-owner admitted", async () => {
    await expect(
      resolveWeixinSenderAccess(
        {
          accountId: "account-test",
          senderId: "user-paired",
          rawBody: "hello",
          config: { commands: { ownerAllowFrom: ["openclaw-weixin:user-owner"] } },
          readAllowFromStore: async () => ["user-paired"],
        },
        { loadLegacy: async () => null },
      ),
    ).resolves.toEqual({ dropped: false, commandAuthorized: false });
  });

  it("does not grant a prefixed owner admission through another account's pairing store", async () => {
    const stateDir = await mkdtemp(path.join(tmpdir(), "weixin-command-owner-"));
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_OAUTH_DIR", path.join(stateDir, "credentials"));
    try {
      await registerUserInFrameworkStore({ accountId: "account-paired", userId: "user-owner" });
      const resolveAccess = (accountId: string) =>
        resolveWeixinSenderAccess(
          {
            accountId,
            senderId: "user-owner",
            rawBody: "/exec",
            config: { commands: { ownerAllowFrom: ["openclaw-weixin:user-owner"] } },
          },
          { loadLegacy: async () => null },
        );

      await expect(resolveAccess("account-paired")).resolves.toEqual({ dropped: false, commandAuthorized: true });
      await expect(resolveAccess("account-unpaired")).resolves.toEqual({ dropped: true, commandAuthorized: false });
    } finally {
      vi.unstubAllEnvs();
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it("fails closed when a legacy host does not provide the command runtime", async () => {
    await expect(
      resolveWeixinSenderAccess(
        {
          accountId: "account-test",
          senderId: "user-test",
          rawBody: "hello",
          config: {},
        },
        {
          loadLegacy: async () => ({
            resolveDirectDmAuthorizationOutcome: () => "allowed",
            resolveSenderCommandAuthorizationWithRuntime: async () => ({ senderAllowedForCommands: true }),
          }),
        },
      ),
    ).rejects.toThrow("host command runtime is missing");
  });
});
