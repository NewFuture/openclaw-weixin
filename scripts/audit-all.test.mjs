import { describe, expect, it } from "vitest";

import { assertAuditReport, blockingAuditFindings, npmAuditLaunch } from "./audit-all.mjs";

function bundledNpmReport() {
  return {
    vulnerabilities: {
      openclaw: { nodes: ["node_modules/openclaw"], isDirect: true, via: ["npm"] },
      npm: { nodes: ["node_modules/npm"], isDirect: false, via: ["tar", "minimatch"] },
      tar: { nodes: ["node_modules/npm/node_modules/tar"], via: [{ name: "tar" }] },
      minimatch: { nodes: ["node_modules/npm/node_modules/minimatch"], via: [{ name: "minimatch" }] },
    },
  };
}

describe("dependency audit gate", () => {
  it("ignores advisories that exist only inside OpenClaw's bundled npm package", () => {
    expect(
      blockingAuditFindings({
        vulnerabilities: {
          "brace-expansion": { nodes: ["node_modules/npm/node_modules/brace-expansion"] },
        },
      }),
    ).toEqual([]);
  });

  it("rejects an error payload that has no vulnerability report", () => {
    expect(() => assertAuditReport({ error: { code: "EAUDIT", summary: "audit endpoint failed" } }, 1)).toThrow(
      "did not return a vulnerability report",
    );
    expect(() => assertAuditReport({ vulnerabilities: {} }, null)).toThrow("exited with status");
    expect(() => assertAuditReport({ vulnerabilities: [] }, 1)).toThrow("did not return a vulnerability report");
  });

  it("keeps a status 1 vulnerability report eligible for the bundled-npm exception", () => {
    const report = assertAuditReport(
      { vulnerabilities: { "brace-expansion": { nodes: ["node_modules/npm/node_modules/brace-expansion"] } } },
      1,
    );
    expect(blockingAuditFindings(report)).toEqual([]);
  });

  it("launches npm through node when npm_execpath is set, including on Windows", () => {
    expect(npmAuditLaunch({ npm_execpath: "C:\\npm\\bin\\npm-cli.js" }, "win32", "C:\\node.exe")).toEqual({
      command: "C:\\node.exe",
      args: ["C:\\npm\\bin\\npm-cli.js", "audit", "--json", "--registry", "https://registry.npmjs.org"],
    });
  });

  it("launches npm through the Windows command interpreter when npm_execpath is absent", () => {
    expect(npmAuditLaunch({ ComSpec: "C:\\Windows\\System32\\cmd.exe" }, "win32", "C:\\node.exe")).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "npm audit --json --registry https://registry.npmjs.org"],
    });
    expect(npmAuditLaunch({}, "linux", "/usr/bin/node")).toEqual({
      command: "npm",
      args: ["audit", "--json", "--registry", "https://registry.npmjs.org"],
    });
  });

  it("still fails advisories in the plugin dependency tree", () => {
    expect(
      blockingAuditFindings({
        vulnerabilities: {
          "brace-expansion": { nodes: ["node_modules/brace-expansion"] },
        },
      }),
    ).toEqual([{ name: "brace-expansion", nodes: ["node_modules/brace-expansion"] }]);
  });

  it("does not count the npm and OpenClaw meta-advisories when every cause is inside the npm bundle", () => {
    expect(blockingAuditFindings(bundledNpmReport())).toEqual([]);
  });

  it("keeps all related findings blocking when a cause also affects a package outside the bundle", () => {
    const report = bundledNpmReport();
    report.vulnerabilities.tar.nodes.push("node_modules/tar");

    expect(blockingAuditFindings(report).map(({ name }) => name)).toEqual(["openclaw", "npm", "tar"]);
  });

  it.each(["openclaw", "npm"])("does not exempt a direct advisory on %s", (name) => {
    const report = bundledNpmReport();
    report.vulnerabilities[name].via.push({ name });

    expect(blockingAuditFindings(report)).toContainEqual({ name, nodes: [`node_modules/${name}`] });
  });

  it("does not exempt meta-advisories whose causes are missing from the report", () => {
    const report = bundledNpmReport();
    delete report.vulnerabilities.tar;

    expect(blockingAuditFindings(report).map(({ name }) => name)).toEqual(["openclaw", "npm"]);
  });

  it("exempts npm parents when an indirect bundled cause leads to a bundled advisory", () => {
    const report = bundledNpmReport();
    report.vulnerabilities.npm.via.push("glob");
    report.vulnerabilities.glob = {
      nodes: ["node_modules/npm/node_modules/glob"],
      via: ["minimatch"],
    };

    expect(blockingAuditFindings(report)).toEqual([]);
  });

  it.each(["missing-package", "glob"])("keeps npm parents blocking for an unresolved bundled cause: %s", (cause) => {
    const report = bundledNpmReport();
    report.vulnerabilities.npm.via.push("glob");
    report.vulnerabilities.glob = {
      nodes: ["node_modules/npm/node_modules/glob"],
      via: [cause],
    };

    expect(blockingAuditFindings(report).map(({ name }) => name)).toEqual(["openclaw", "npm"]);
  });
});
