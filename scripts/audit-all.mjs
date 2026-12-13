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

function isBundledNpmNode(node) {
  return String(node).replaceAll("\\", "/").startsWith(BUNDLED_NPM_PREFIX);
}

function isMetaAdvisoryAt(vulnerability, node, isBundledCause) {
  return (
    Array.isArray(vulnerability?.nodes) &&
    vulnerability.nodes.length === 1 &&
    String(vulnerability.nodes[0]).replaceAll("\\", "/") === node &&
    Array.isArray(vulnerability.via) &&
    vulnerability.via.length > 0 &&
    vulnerability.via.every(isBundledCause)
  );
}

export function blockingAuditFindings(report) {
  const vulnerabilities = report.vulnerabilities;
  const blocking = [];
  const bundledOnly = new Set();
  for (const [name, vulnerability] of Object.entries(vulnerabilities)) {
    const nodes = Array.isArray(vulnerability?.nodes) ? vulnerability.nodes : [];
    const outsideBundledNpm = nodes.filter((node) => !isBundledNpmNode(node));
    if (nodes.length === 0 || outsideBundledNpm.length > 0) {
      blocking.push({ name, nodes: outsideBundledNpm.length > 0 ? outsideBundledNpm : nodes });
    } else {
      bundledOnly.add(name);
    }
  }

  const visiting = new Set();
  function isBundledCause(name) {
    if (!bundledOnly.has(name) || visiting.has(name)) return false;
    const via = vulnerabilities[name].via;
    if (!Array.isArray(via) || via.length === 0) return false;

    visiting.add(name);
    const bundled = via.every((cause) => (typeof cause === "string" ? isBundledCause(cause) : cause?.name === name));
    visiting.delete(name);
    return bundled;
  }

  // npm audit also reports the parents of a bundled advisory as vulnerable.
  const bundledNpmMeta =
    vulnerabilities.npm?.isDirect === false &&
    isMetaAdvisoryAt(vulnerabilities.npm, "node_modules/npm", isBundledCause);
  if (!bundledNpmMeta) return blocking;

  const openClawNpmMeta = isMetaAdvisoryAt(
    vulnerabilities.openclaw,
    "node_modules/openclaw",
    (cause) => cause === "npm",
  );
  return blocking.filter(({ name }) => name !== "npm" && !(name === "openclaw" && openClawNpmMeta));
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
        `Ignoring ${bundled.length} audit findings attributable only to OpenClaw's npm bundle: ${bundled.join(", ")}`,
      );
    }
    return;
  }
  console.error("npm audit found vulnerabilities not attributable solely to OpenClaw's bundled npm package:");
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
