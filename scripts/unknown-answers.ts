/**
 * Unknown-answer worker (Montréallion 2.0, step 8).
 *
 *   npm run unknown -- harvest          queue new incorrect inputs from `submissions`
 *   npm run unknown -- verify [N]       deterministic stages 1–4, then the AI referee (if configured) on up to N entries
 *   npm run unknown -- run [N]          harvest + verify (what the scheduled job runs)
 *   npm run unknown -- export           accepted "valid but missing" answers → etl/review/missing-answers.json
 *
 * Reads DATABASE_URL; the AI referee is used only when ANTHROPIC_API_KEY is set (see .env.example for budgets).
 * AI settings: environment defaults (.env.example), overridden by the admin console (/admin/ai).
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { effectiveAiConfig, gatewayFor } from "../src/lib/server/llm.ts";
import { harvest, missingAnswers, verify } from "../src/lib/server/unknown-answers.ts";
import { connect } from "./db.ts";

if (import.meta.main) {
  const [cmd, n] = process.argv.slice(2);
  const sql = connect();
  try {
    if (cmd === "harvest" || cmd === "run") await harvest(sql, {}, console.log);
    if (cmd === "verify" || cmd === "run") {
      // Environment defaults, overridden by the admin console's AI settings.
      const cfg = await effectiveAiConfig(sql);
      const gateway = await gatewayFor(sql, "referee");
      console.log(gateway ? `AI referee: ${gateway.provider.model}` : `AI referee: off (${cfg.hasKey ? "switched off" : "no ANTHROPIC_API_KEY"}) — unresolved inputs stay pending`);
      await verify(sql, { limit: Number(n) || 200, gateway, minPlayersForAi: cfg.minPlayers }, console.log);
      if (gateway) console.log(`AI: ${gateway.requests} requests, $${gateway.spent.toFixed(4)}`);
    }
    if (cmd === "export") {
      const rows = await missingAnswers(sql);
      writeFileSync(join(import.meta.dirname, "..", "etl", "review", "missing-answers.json"), JSON.stringify(rows, null, 2) + "\n");
      console.log(`exported ${rows.length} accepted missing answers → etl/review/missing-answers.json`);
    }
    if (!["harvest", "verify", "run", "export"].includes(cmd)) throw new Error("usage: npm run unknown -- harvest|verify [N]|run [N]|export");
  } finally {
    await sql.end();
  }
}
