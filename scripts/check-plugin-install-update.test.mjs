import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  checkPluginInstallUpdate,
  formatCheckFailure,
  isolatedEnvironment,
  PluginLifecycleCheckFailure,
} from "./check-plugin-install-update.mjs";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));

const dnsFailure = "fetch failed | getaddrinfo ENOTFOUND clawhub.ai | ENOTFOUND";
const acknowledgeRisk = "--acknowledge-clawhub-risk";
const currentHelp = "--accept-capabilities\n--acknowledge-install-policy-warning";

describe("plugin install and update check isolation", () => {
  it("removes inherited host, package, and credential configuration", () => {
    const parentEnvironment = {
      CLAWHUB_GITHUB_CODELOAD_BASE_URL: "https://codeload.example.test/",
      CLAWHUB_TOKEN: "synthetic-clawhub-token",
      CLAWHUB_URL: "https://clawhub.example.test/",
      NODE_AUTH_TOKEN: "synthetic-node-token",
      OPENCLAW_CLAWHUB_URL: "https://openclaw-clawhub.example.test/",
      OPENCLAW_NIX_MODE: "1",
      openclaw_workspace_dir: "synthetic-workspace",
      npm_config_registry: "https://private.example.test/",
      NPM_CONFIG_USERCONFIG: "synthetic-user-config",
      NPM_TOKEN: "synthetic-npm-token",
      PATH: "synthetic-path",
    };

    const environment = isolatedEnvironment("temporary-state", parentEnvironment);

    expect(environment).toMatchObject({
      CLAWHUB_CONFIG_PATH: path.join("temporary-state", "clawhub.json"),
      CLAWDHUB_CONFIG_PATH: path.join("temporary-state", "clawhub.json"),
      NPM_CONFIG_CACHE: path.join("temporary-state", "npm-cache"),
      NPM_CONFIG_GLOBALCONFIG: path.join("temporary-state", "npmrc-global"),
      NPM_CONFIG_REGISTRY: "https://registry.npmjs.org/",
      NPM_CONFIG_USERCONFIG: path.join("temporary-state", "npmrc"),
      OPENCLAW_OAUTH_DIR: path.join("temporary-state", "oauth"),
      PATH: "synthetic-path",
    });
    expect(environment.CLAWHUB_TOKEN).toBeUndefined();
    expect(environment.CLAWHUB_GITHUB_CODELOAD_BASE_URL).toBeUndefined();
    expect(environment.CLAWHUB_URL).toBeUndefined();
    expect(environment.NODE_AUTH_TOKEN).toBeUndefined();
    expect(environment.npm_config_registry).toBeUndefined();
    expect(environment.NPM_TOKEN).toBeUndefined();
    expect(environment.OPENCLAW_CLAWHUB_URL).toBeUndefined();
    expect(environment.OPENCLAW_NIX_MODE).toBeUndefined();
    expect(environment.openclaw_workspace_dir).toBeUndefined();
  });

  it("does not expose untrusted error details", () => {
    expect(formatCheckFailure(new Error("untrusted diagnostic"))).toBe(
      "Plugin lifecycle check failed: unexpected error",
    );
    expect(formatCheckFailure(new PluginLifecycleCheckFailure("npm update exited with status 1"))).toBe(
      "Plugin lifecycle check failed: npm update exited with status 1",
    );
  });
});

describe("per-registry plugin lifecycle check", () => {
  let root;
  let commands;

  function fakeCli(run = () => undefined, help = {}) {
    vi.mocked(spawnSync).mockImplementation((_node, [, ...args], { cwd, env }) => {
      const [, command, target] = args;
      commands.push({ command, target, args, cwd });
      expect(env.OPENCLAW_OAUTH_DIR).toBe(path.join(cwd, "oauth"));
      const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
      if (target === "--help") return ok(help[command] ?? currentHelp);
      if (command === "list") return ok('{"plugins":[{"id":"openclaw-weixin","status":"loaded"}]}');
      return run(command, args) ?? ok();
    });
  }

  const failed = (stderr, stdout = "") => ({ status: 1, stderr, stdout });

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "weixin-lifecycle-test-"));
    const host = path.join(root, "node_modules", "openclaw");
    await mkdir(host, { recursive: true });
    await writeFile(path.join(host, "package.json"), '{"version":"2026.7.35"}');
    vi.stubEnv("OPENCLAW_EXPECTED_VERSION", "2026.7.35");
    commands = [];
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(async () => {
    const stateDirectories = new Set(commands.map(({ cwd }) => cwd));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.mocked(spawnSync).mockReset();
    await rm(root, { recursive: true, force: true });
    for (const cwd of stateDirectories) expect(existsSync(cwd)).toBe(false);
  });

  it("runs npm alone, preserving the forced install, update, and load assertions", async () => {
    fakeCli(undefined, {
      install: `${currentHelp}\n${acknowledgeRisk}`,
      update: `${currentHelp}\n${acknowledgeRisk}`,
    });

    await checkPluginInstallUpdate("npm", root);

    expect(commands.map(({ args }) => args)).toEqual([
      ["plugins", "install", "--help"],
      ["plugins", "update", "--help"],
      ["plugins", "install", "npm:openclaw-weixin", "--force", "--accept-capabilities"],
      ["plugins", "list", "--json"],
      ["plugins", "update", "openclaw-weixin", "--accept-capabilities"],
      ["plugins", "list", "--json"],
    ]);
  });

  it.each([
    { install: true, update: true },
    { install: false, update: false },
    { install: false, update: true },
  ])("acknowledges ClawHub warnings only for commands that support it (%j)", async (supported) => {
    const flags = (command) => (supported[command] ? [acknowledgeRisk] : ["--accept-capabilities"]);
    fakeCli(
      (command, args) => {
        if (supported[command] && !args.includes(acknowledgeRisk)) {
          const phase = command === "install" ? "Install" : "Update";
          return failed(`${phase} cancelled; rerun with ${acknowledgeRisk} to continue after reviewing the warning.`);
        }
      },
      {
        install: supported.install ? acknowledgeRisk : currentHelp,
        update: supported.update ? acknowledgeRisk : currentHelp,
      },
    );

    await checkPluginInstallUpdate("clawhub", root);

    expect(commands.map(({ args }) => args)).toEqual([
      ["plugins", "install", "--help"],
      ["plugins", "update", "--help"],
      ["plugins", "install", "clawhub:@newfuture/openclaw-wechat", ...flags("install")],
      ["plugins", "list", "--json"],
      ["plugins", "update", "openclaw-weixin", ...flags("update")],
      ["plugins", "list", "--json"],
    ]);
  });

  it.each([
    ["install", dnsFailure, "registry request failure"],
    [
      "install",
      `Install cancelled; rerun with ${acknowledgeRisk} to continue after reviewing the warning.`,
      "ClawHub risk acknowledgement required",
    ],
    ["install", "ClawHub blocked this release; install was not started.", "install policy or trust failure"],
    ["update", "ClawHub release trust check failed: synthetic detail", "install policy or trust failure"],
    ["update", "ClawHub download rejected: archive integrity mismatch", "artifact integrity failure"],
  ])("fails the ClawHub lifecycle on a %s error (%s)", async (phase, diagnostic, category) => {
    fakeCli((command) => (command === phase ? failed(diagnostic) : undefined), {
      install: acknowledgeRisk,
      update: acknowledgeRisk,
    });

    await expect(checkPluginInstallUpdate("clawhub", root)).rejects.toThrow(
      `ClawHub ${phase} exited with status 1 (${category})`,
    );
    expect(commands.filter(({ target }) => target === "clawhub:@newfuture/openclaw-wechat")).toHaveLength(1);
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Validated"));
  });

  it("does not confuse a subprocess timeout with a ClawHub request timeout", async () => {
    fakeCli(() => ({ ...failed(dnsFailure), error: { code: "ETIMEDOUT" } }));

    await expect(checkPluginInstallUpdate("clawhub", root)).rejects.toThrow("did not finish before the 600s timeout");
    expect(commands.filter(({ target }) => target === "clawhub:@newfuture/openclaw-wechat")).toHaveLength(1);
  });

  it("requires an explicit supported source", async () => {
    await expect(checkPluginInstallUpdate(undefined, root)).rejects.toThrow("expected source: npm or clawhub");
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
