import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BUNDLED_NPM_PREFIX = "node_modules/npm/";

export function assertAuditReport(report, status) {
  if (status !== 0 && status !== 1) {
    throw new Error(`npm audit exited with status ${status ?? "none"}`);
  }
  if (!report || typeof report !== "object" || Array.isArray(report) || !isVulnerabilityMap(report.vulnerabilities)) {
    const error = report?.error;
    const detail =
      (error && typeof error === "object" ? error.summary || error.message || error.code : undefined) ||
      report?.message ||
      "invalid report";
    throw new Error(`npm audit did not return a vulnerability report: ${detail}`);
  }
  return report;
}

function isVulnerabilityMap(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function blockingAuditFindings(report) {
  const vulnerabilities = report.vulnerabilities;
  const blocking = new Map();
  for (const [name, vulnerability] of Object.entries(vulnerabilities)) {
    const nodes = Array.isArray(vulnerability?.nodes) ? vulnerability.nodes : [];
    const outsideBundledNpm = nodes.filter(
      (node) => !String(node).replaceAll("\\", "/").startsWith(BUNDLED_NPM_PREFIX),
    );
    if (nodes.length === 0 || outsideBundledNpm.length > 0) {
      blocking.set(name, { name, nodes: outsideBundledNpm });
    }
  }

  // npm audit propagates the same bundled advisories to npm and its host dependency.
  for (const name of ["npm", "openclaw"]) {
    const nodes = blocking.get(name)?.nodes;
    const via = vulnerabilities[name]?.via;
    if (
      nodes?.length === 1 &&
      String(nodes[0]).replaceAll("\\", "/") === `node_modules/${name}` &&
      Array.isArray(via) &&
      via.length > 0 &&
      via.every((cause) => typeof cause === "string" && Object.hasOwn(vulnerabilities, cause) && !blocking.has(cause))
    ) {
      blocking.delete(name);
    }
  }
  return [...blocking.values()];
}

export function npmAuditLaunch(env = process.env, platform = process.platform, execPath = process.execPath) {
  const npmArgs = ["audit", "--json", "--registry", "https://registry.npmjs.org"];
  const npmExecPath = env.npm_execpath;
  if (npmExecPath) {
    return { command: execPath, args: [npmExecPath, ...npmArgs] };
  }
  if (platform === "win32") {
    return { command: env.ComSpec, args: ["/d", "/s", "/c", `npm ${npmArgs.join(" ")}`] };
  }
  return { command: "npm", args: npmArgs };
}

function readAuditReport() {
  const launch = npmAuditLaunch();
  const result = spawnSync(launch.command, launch.args, {
    encoding: "utf8",
  });
  if (result.error) {
    throw new Error(`npm audit failed to start: ${result.error.message}`);
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  const jsonStart = output.indexOf("{");
  if (jsonStart < 0) {
    throw new Error(output || "npm audit did not return JSON");
  }
  return { report: JSON.parse(output.slice(jsonStart)), status: result.status };
}

function main() {
  const { report, status } = readAuditReport();
  const accepted = assertAuditReport(report, status);
  const blocking = blockingAuditFindings(accepted);
  if (blocking.length === 0) {
    const bundled = Object.keys(report.vulnerabilities ?? {});
    if (bundled.length > 0) {
      console.log(
        `Ignoring ${bundled.length} advisories bundled inside OpenClaw's npm dependency: ${bundled.join(", ")}`,
      );
    }
    return;
  }
  console.error("npm audit found vulnerabilities outside OpenClaw's bundled npm package:");
  for (const finding of blocking) {
    console.error(`- ${finding.name}: ${finding.nodes.join(", ") || "unknown path"}`);
  }
  process.exitCode = 1;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : undefined;
if (import.meta.url === invokedPath) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
