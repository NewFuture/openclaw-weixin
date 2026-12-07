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
vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));

const dnsFailure = "fetch failed | getaddrinfo ENOTFOUND clawhub.ai | ENOTFOUND";
const resolvingClawHub = "Resolving clawhub:openclaw-wechat…\n";
const updateDnsFailure = `Failed to update openclaw-weixin: ${dnsFailure} (ClawHub clawhub:openclaw-wechat).`;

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
  let warn;

  function fakeCli(fail = () => undefined) {
    vi.mocked(spawnSync).mockImplementation((_node, [, ...args], { cwd, env }) => {
      const [, command, target] = args;
      commands.push({ command, target, args, cwd });
      expect(env.OPENCLAW_OAUTH_DIR).toBe(path.join(cwd, "oauth"));
      const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
      if (target === "--help") return ok("--accept-capabilities");
      if (command === "list") return ok('{"plugins":[{"id":"openclaw-weixin","status":"loaded"}]}');
      return fail(command) ?? ok();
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
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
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
    fakeCli();

    await checkPluginInstallUpdate("npm", root);

    expect(commands.map(({ args }) => args)).toEqual([
      ["plugins", "install", "--help"],
      ["plugins", "update", "--help"],
      ["plugins", "install", "npm:openclaw-weixin", "--force", "--accept-capabilities"],
      ["plugins", "list", "--json"],
      ["plugins", "update", "openclaw-weixin", "--accept-capabilities"],
      ["plugins", "list", "--json"],
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ["install", dnsFailure],
    ["update", updateDnsFailure],
    ["install", "fetch failed | getaddrinfo ENOTFOUND clawhub.ai"],
    ["install", dnsFailure.replaceAll("ENOTFOUND", "EAI_AGAIN")],
    ["install", "ClawHub request timed out after 30000ms"],
  ])("retries confirmed ClawHub %s transport failure with fresh state", async (phase, diagnostic) => {
    let failures = 0;
    fakeCli((command) => (phase === command && failures++ === 0 ? failed(diagnostic, resolvingClawHub) : undefined));

    await checkPluginInstallUpdate("clawhub", root);

    const installs = commands.filter(({ target }) => target === "clawhub:openclaw-wechat");
    expect(installs).toHaveLength(2);
    expect(installs[0].cwd).not.toBe(installs[1].cwd);
    expect(commands.at(-1).args).toEqual(["plugins", "list", "--json"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("warns instead of passing the probe when a confirmed ClawHub outage persists", async () => {
    fakeCli(() => failed(dnsFailure, resolvingClawHub));

    await checkPluginInstallUpdate("clawhub", root);

    expect(commands.filter(({ target }) => target === "clawhub:openclaw-wechat")).toHaveLength(2);
    expect(commands.some(({ command }) => command === "list")).toBe(false);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "::warning title=ClawHub lifecycle check::ClawHub install: confirmed network failure (ENOTFOUND) after 2 attempts; install/update not verified.",
    );
    expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining("Validated"));
  });

  it.each([
    ["npm", dnsFailure, ""],
    ["clawhub", "ClawHub refused to proceed", ""],
    ["clawhub", "fetch failed", ""],
    ["clawhub", "ClawHub /api/v1/packages/openclaw-wechat failed (403): denied", ""],
    ["clawhub", "fetch failed | getaddrinfo ENOTFOUND clawhub.ai | EAI_AGAIN", ""],
    ["clawhub", "fetch failed | getaddrinfo ENOTFOUND registry.npmjs.org | ENOTFOUND", ""],
    ["clawhub", "ClawHub download rejected: archive integrity mismatch", ""],
    ["clawhub", "Plugin requires OpenClaw >=2026.8.0", ""],
    ["clawhub", `ClawHub release trust check failed: ${dnsFailure}`, ""],
    ["clawhub", dnsFailure, "Install rejected by security policy"],
  ])("does not soften %s exit failure for %s", async (source, stderr, stdout) => {
    fakeCli(() => failed(stderr, stdout));

    await expect(checkPluginInstallUpdate(source, root)).rejects.toThrow(PluginLifecycleCheckFailure);

    expect(commands.filter(({ command, target }) => command === "install" && target !== "--help")).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not suppress an unclassified failure on the retry", async () => {
    let attempts = 0;
    fakeCli(() => failed(attempts++ === 0 ? dnsFailure : "untrusted diagnostic"));

    await expect(checkPluginInstallUpdate("clawhub", root)).rejects.toThrow(
      "ClawHub install exited with status 1 (unclassified command failure)",
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps ClawHub update trust rejection fatal even when it mentions a DNS error", async () => {
    fakeCli((command) =>
      command === "update"
        ? failed(`Skipped openclaw-weixin ClawHub update: ClawHub release trust check failed: ${dnsFailure}`)
        : undefined,
    );

    await expect(checkPluginInstallUpdate("clawhub", root)).rejects.toThrow("install policy or trust failure");
    expect(commands.filter(({ target }) => target === "clawhub:openclaw-wechat")).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("does not confuse a subprocess timeout with a ClawHub request timeout", async () => {
    fakeCli(() => ({ ...failed(dnsFailure), error: { code: "ETIMEDOUT" } }));

    await expect(checkPluginInstallUpdate("clawhub", root)).rejects.toThrow("did not finish before the 600s timeout");
    expect(commands.filter(({ target }) => target === "clawhub:openclaw-wechat")).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it("requires an explicit supported source", async () => {
    await expect(checkPluginInstallUpdate(undefined, root)).rejects.toThrow("expected source: npm or clawhub");
    expect(spawnSync).not.toHaveBeenCalled();
  });
});
