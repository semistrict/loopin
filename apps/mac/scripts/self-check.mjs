#!/usr/bin/env node
/**
 * Runs the bundled app's live self-check (`--self-check`, see SelfCheckRunner.swift) and
 * summarizes its report.
 *
 *   node scripts/self-check.mjs [path/to/Loopin.app]      (default: build/Loopin.app)
 *
 * Serves self-check/fixture/ on a local port for the interaction commands, launches the app, waits
 * for it to write self-check/out/report.json (plus images next to it) and quit, then prints which
 * checks passed and failed. Exits non-zero if any failed. The app uses throwaway storage, so this
 * never touches your loopin session or shared tabs.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";

const macDir = resolve(import.meta.dirname, "..");
const app = resolve(process.argv[2] ?? join(macDir, "build/Loopin.app"));
const fixtureDir = join(macDir, "self-check/fixture");
const outDir = join(macDir, "self-check/out");
const reportPath = join(outDir, "report.json");

const CONTENT_TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css" };

const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname.replace(/^\/+/, "") || "index.html";
  const file = resolve(fixtureDir, path);
  if (!file.startsWith(`${fixtureDir}/`)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const body = readFileSync(file);
    res.writeHead(200, { "Content-Type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream" }).end(body);
  } catch {
    res.writeHead(404).end("Not found");
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const fixtureUrl = `http://127.0.0.1:${server.address().port}/`;

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

console.log(`self-check: ${app}\n  fixture ${fixtureUrl}\n  report  ${reportPath}`);
const exitCode = await new Promise((done, fail) => {
  // Through LaunchServices, as a user opens it, so the app comes to the front: the self-check
  // drives keyboard shortcuts, which act on the key window of the active app.
  const child = spawn(
    "open",
    ["-W", "-n", app, "--args", "--self-check", reportPath, "--self-check-fixture", fixtureUrl],
    { stdio: "inherit" },
  );
  child.on("error", fail);
  child.on("exit", (code) => done(code));
});
server.close();

let report;
try {
  report = JSON.parse(readFileSync(reportPath, "utf8"));
} catch (error) {
  console.error(`self-check: no report (app exited with ${exitCode}): ${error.message}`);
  process.exit(1);
}

/** Every page check and Swift-side check, as name → ok. */
const results = [];
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const outcome = (name, check) =>
  results.push({ name, ok: check.ok === true, detail: check.ok === true ? "" : (check.error ?? JSON.stringify(check)) });
for (const [section, value] of Object.entries(report)) {
  if (!isObject(value)) continue;
  if ("ok" in value || typeof value.error === "string") outcome(section, value);
  for (const [name, check] of Object.entries(value.checks ?? {})) outcome(`${section}.${name}`, check);
  for (const [name, check] of Object.entries(value)) {
    if (name !== "checks" && isObject(check) && "ok" in check) outcome(`${section}.${name}`, check);
  }
}

for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.detail ? `  — ${r.detail.slice(0, 400)}` : ""}`);
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed; report and images in ${outDir}`);
process.exit(failed.length === 0 ? 0 : 1);
