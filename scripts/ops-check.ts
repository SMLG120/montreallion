/**
 * Operations health check (Montréallion 2.0 step 12). Read-only.
 *
 *   npm run ops:check [-- --markdown <file>]
 *
 * Prints a Markdown report (also appended to the GitHub job summary when $GITHUB_STEP_SUMMARY is set) and exits 1
 * when a finding is an error, so a scheduled workflow fails and GitHub notifies the owner. It also writes
 * `schema=current|behind` to $GITHUB_OUTPUT, so later steps that need the newest tables can be skipped safely.
 */
import { appendFileSync, readdirSync, writeFileSync } from "node:fs";
import { assess, collect, report } from "../src/lib/server/ops-health.ts";
import { connect, MIGRATIONS } from "./db.ts";

if (import.meta.main) {
  const args = process.argv.slice(2);
  const mdFile = args.includes("--markdown") ? args[args.indexOf("--markdown") + 1] : null;
  const sql = connect();
  try {
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql"));
    const snap = await collect(sql, files);
    const findings = assess(snap);
    const md = report(findings, snap);
    console.log(md);
    if (mdFile) writeFileSync(mdFile, md);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
    const behind = files.some((f) => !snap.migrations.applied.includes(f));
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `schema=${behind ? "behind" : "current"}\n`);
    if (findings.some((f) => f.level === "error")) process.exitCode = 1;
  } finally {
    await sql.end();
  }
}
