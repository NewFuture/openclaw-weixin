import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  assertConfigMutationResultPreserved,
  assertHostVersionSpec,
  assertReloadConfigPreserved,
  hostSupportsChannelAliases,
  selectHostVersion,
  stageCliPluginRoot,
} from "./check-host-compatibility.mjs";

describe("stageCliPluginRoot", () => {
  it("copies the built plugin and production dependencies without the host SDK tree", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "openclaw-weixin-stage-root-"));
    const stage = await mkdtemp(path.join(tmpdir(), "openclaw-weixin-stage-"));
    try {
      await writeFile(
        path.join(root, "package.json"),
        `${JSON.stringify({ dependencies: { "qrcode-terminal": "0.0.0" } })}\n`,
      );
      await writeFile(path.join(root, "openclaw.plugin.json"), "{}\n");
      await mkdir(path.join(root, "dist"), { recursive: true });
      await writeFile(path.join(root, "dist", "index.js"), "export {}\n");
      await mkdir(path.join(root, "node_modules", "qrcode-terminal"), { recursive: true });
      await writeFile(path.join(root, "node_modules", "qrcode-terminal", "package.json"), "{}\n");
      await mkdir(path.join(root, "node_modules", "openclaw"), { recursive: true });
      await writeFile(path.join(root, "node_modules", "openclaw", "package.json"), "{}\n");

      await stageCliPluginRoot(root, stage);

      await expect(readFile(path.join(stage, "dist", "index.js"), "utf8")).resolves.toBe("export {}\n");
      await expect(readFile(path.join(stage, "node_modules", "qrcode-terminal", "package.json"), "utf8")).resolves.toBe(
        "{}\n",
      );
      await expect(readFile(path.join(stage, "node_modules", "openclaw", "package.json"), "utf8")).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(stage, { recursive: true, force: true });
    }
  });
});

describe("assertHostVersionSpec", () => {
  it.each([
    ["2026.6.x", "2026.6.35"],
    ["2026.6.x", "2026.6.36"],
    ["2026.9.x", "2026.9.33"],
    ["2026.10.x", "2026.10.8"],
    ["2026.10.5", "2026.10.5"],
    ["beta", "2026.10.10-beta.2"],
    ["beta", "2026.10.5"],
  ])("accepts %s resolved to %s", (spec, installedVersion) => {
    expect(() => assertHostVersionSpec(spec, installedVersion)).not.toThrow();
  });

  it.each([
    ["2026.6.x", "2026.7.35"],
    ["2026.6.x", "2027.6.35"],
    ["2026.6.x", "2026.6.36-beta.1"],
    ["2026.6.x", "2026.6.35.1"],
    ["2026.6.x", "2026.6.x"],
    ["2026.10.x", "2026.11.1"],
    ["2026.10.x", "2026.10.9-beta.1"],
    ["2026.10.5", "2026.10.4"],
    ["latest", "2026.10.5"],
  ])("rejects %s resolved to %s", (spec, installedVersion) => {
    expect(() => assertHostVersionSpec(spec, installedVersion)).toThrow(
      `expected OpenClaw ${spec}, found ${installedVersion}`,
    );
  });
});

describe("selectHostVersion", () => {
  it("selects the highest numeric stable patch before installing an overlapping monthly range", () => {
    const releases = ["2026.10.5", "2026.10.35", "2026.10.9"].map((version) => ({ version }));
    expect(selectHostVersion("2026.10.x", releases)).toBe("2026.10.35");
  });

  it("prefers the highest non-deprecated patch over a newer deprecated patch", () => {
    const releases = [
      { version: "2026.10.35", deprecated: "superseded" },
      { version: "2026.10.9" },
      { version: "2026.10.10" },
    ];
    expect(selectHostVersion("2026.10.x", releases)).toBe("2026.10.10");
  });

  it("uses the highest patch if all matches are deprecated", () => {
    const releases = ["2026.10.5", "2026.10.35"].map((version) => ({ version, deprecated: "superseded" }));
    expect(selectHostVersion("2026.10.x", releases)).toBe("2026.10.35");
  });

  it("uses the exact version supplied by the beta tag", () => {
    const release = { version: "2026.12.12-beta.1", deprecated: "superseded" };
    expect(selectHostVersion("beta", release)).toBe("2026.12.12-beta.1");
  });

  it.each([
    ["2026.10.x", []],
    ["2026.10.x", [{ version: "2026.10.35" }, { version: "2026.11.1" }]],
    ["2026.10.x", { version: "2026.10.35-beta.1" }],
    ["2026.10.x", { version: "2026.10.35", deprecated: true }],
    ["beta", { version: "latest" }],
    ["beta", [{ version: "2026.12.11" }, { version: "2026.12.12-beta.1" }]],
  ])("rejects invalid npm version output for %s (%j)", (spec, versions) => {
    expect(() => selectHostVersion(spec, versions)).toThrow();
  });
});

describe("hostSupportsChannelAliases", () => {
  it.each([
    ["2026.6.1", false],
    ["2026.6.35", true],
    ["2026.7.1", true],
    ["2026.8.1-beta.2", true],
    ["2027.1.1", true],
  ])("classifies OpenClaw %s", (version, expected) => {
    expect(hostSupportsChannelAliases(version)).toBe(expected);
  });

  describe("assertReloadConfigPreserved", () => {
    const source = {
      gateway: { port: 19001 },
      channels: {
        "openclaw-weixin": {
          replyProgressMessages: false,
          accounts: { "account-1": { enabled: false } },
          channelConfigUpdatedAt: "2000-01-01T00:00:00.000Z",
        },
        telegram: { enabled: false },
      },
    };

    function updatedConfig() {
      const config = structuredClone(source);
      config.channels["openclaw-weixin"].channelConfigUpdatedAt = "2026-08-23T00:00:00.000Z";
      return config;
    }

    it("accepts only the timestamp change and host-managed metadata", () => {
      const config = {
        ...updatedConfig(),
        meta: { lastTouchedVersion: "2026.8.2", lastTouchedAt: "2026-08-23T00:00:00.000Z" },
      };

      expect(() => assertReloadConfigPreserved(config, source)).not.toThrow();
      expect(config.meta.lastTouchedVersion).toBe("2026.8.2");
      expect(source.channels["openclaw-weixin"].channelConfigUpdatedAt).toBe("2000-01-01T00:00:00.000Z");
    });

    it.each([undefined, "invalid", "2000-01-01T00:00:00.000Z"])("rejects an unwritten timestamp %s", (timestamp) => {
      const config = updatedConfig();
      config.channels["openclaw-weixin"].channelConfigUpdatedAt = timestamp;

      expect(() => assertReloadConfigPreserved(config, source)).toThrow("did not update the channel timestamp");
    });

    it.each([
      ["root settings", (config) => (config.gateway.port = 18789)],
      ["channel settings", (config) => (config.channels["openclaw-weixin"].replyProgressMessages = true)],
      ["account overrides", (config) => (config.channels["openclaw-weixin"].accounts["account-1"].enabled = true)],
      ["other channels", (config) => (config.channels.telegram.enabled = true)],
      ["removed settings", (config) => (config.logging = { level: "debug" })],
    ])("rejects stale %s", (_label, change) => {
      const config = updatedConfig();
      change(config);

      expect(() => assertReloadConfigPreserved(config, source)).toThrow("changed unrelated source configuration");
    });

    describe("assertConfigMutationResultPreserved", () => {
      function mutationResult() {
        return {
          nextConfig: updatedConfig(),
          afterWrite: { mode: "auto" },
          followUp: { mode: "auto", requiresRestart: false },
        };
      }

      it("accepts runtime defaults when the persisted source is preserved", () => {
        const result = {
          ...mutationResult(),
          nextConfig: { ...updatedConfig(), agents: { list: [{ id: "main" }] } },
        };

        expect(() => assertConfigMutationResultPreserved(result, updatedConfig(), source)).not.toThrow();
      });

      it("accepts legacy results without a separate persisted source", () => {
        expect(() => assertConfigMutationResultPreserved(mutationResult(), updatedConfig(), source)).not.toThrow();
      });

      it.each(["nextConfig", "persistedSourceConfig"])("rejects disk changes even when %s is correct", (field) => {
        const result = { ...mutationResult(), [field]: updatedConfig() };
        const persisted = updatedConfig();
        persisted.gateway.port = 18789;

        expect(() => assertConfigMutationResultPreserved(result, persisted, source)).toThrow(
          "changed unrelated source configuration",
        );
      });

      it("rejects an unwritten timestamp even when the result reports success", () => {
        expect(() => assertConfigMutationResultPreserved(mutationResult(), source, source)).toThrow(
          "did not update the channel timestamp",
        );
      });

      it.each(["afterWrite", "followUp"])("rejects changed %s intent", (field) => {
        const result = { ...mutationResult(), [field]: { mode: "none" } };

        expect(() => assertConfigMutationResultPreserved(result, updatedConfig(), source)).toThrow(
          "did not retain automatic config follow-up intent",
        );
      });
    });
  });

  it("rejects malformed versions instead of guessing", () => {
    expect(() => hostSupportsChannelAliases("beta")).toThrow(/invalid OpenClaw version/);
  });
});
