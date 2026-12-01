/**
 * Provider-independent LLM gateway for server-side and offline jobs (never the request path, never the browser).
 *
 *  • Providers implement `completeJson` (structured JSON output). `AnthropicProvider` calls Claude through the official SDK.
 *  • `Gateway.ask` enforces a per-run request cap and a monthly spend cap read from `ai_usage`, records every call
 *    (failed ones included) in `ai_usage`, validates the output with a zod schema, and stops calling after two failures in a row.
 *  • Configuration comes from environment variables only (see `aiConfig`). Without `ANTHROPIC_API_KEY` the gateway is
 *    disabled and callers keep work pending.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { Sql } from "postgres";
import type { z } from "zod";

if (typeof window !== "undefined") throw new Error("llm.ts is server-only");

/** USD per million tokens (input, output). Unknown models are priced at the highest rate so budgets never under-count. */
export const PRICES: Record<string, [number, number]> = {
  "claude-opus-5-5": [4, 20],
  "claude-sonnet-5-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-opus-5": [5, 25],
  "claude-opus-4-8": [5, 25],
};
const MAX_PRICE: [number, number] = [5, 25];

export const costUsd = (model: string, input: number, output: number) => {
  const [pin, pout] = PRICES[model] ?? MAX_PRICE;
  return Math.round(((input * pin + output * pout) / 1_000_000) * 1e6) / 1e6;
};

export class LlmError extends Error {}
export class BudgetExceeded extends LlmError {}

export type Completion = { data: unknown; inputTokens: number; outputTokens: number; model: string };

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  completeJson(system: string, user: string, schema: Record<string, unknown>, maxTokens: number): Promise<Completion>;
}

type Effort = "low" | "medium" | "high";

export class AnthropicProvider implements LlmProvider {
  readonly name = "anthropic";
  private readonly client: Anthropic;

  readonly model: string;
  private readonly effort: Effort;
  // Plain fields, not parameter properties: scripts run this file under Node's type stripping.
  constructor(model = "claude-opus-5-5", effort: Effort = "medium", client?: Anthropic) {
    this.model = model;
    this.effort = effort;
    // The SDK retries 408/409/429/5xx and connection errors with back-off.
    this.client = client ?? new Anthropic({ maxRetries: 3, timeout: 120_000 });
  }

  async completeJson(system: string, user: string, schema: Record<string, unknown>, maxTokens: number): Promise<Completion> {
    let r: Anthropic.Beta.BetaMessage;
    try {
      r = await this.client.beta.messages.create({
        model: this.model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: "user", content: user }],
        output_config: { effort: this.effort, format: { type: "json_schema", schema } },
        // On a policy decline the API re-runs the request on a fallback model it chooses (recorded in r.model).
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      });
    } catch (e) {
      if (e instanceof Anthropic.APIError) throw new LlmError(`${e.status ?? "connection"}: ${e.message.slice(0, 200)}`);
      throw e;
    }
    if (r.stop_reason === "refusal") throw new LlmError("the model declined the request");
    if (r.stop_reason === "max_tokens") throw new LlmError("output truncated at max_tokens");
    const text = r.content.find((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")?.text;
    if (text === undefined) throw new LlmError("no text block in the response");
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new LlmError("invalid JSON in the response");
    }
    return { data, inputTokens: r.usage.input_tokens, outputTokens: r.usage.output_tokens, model: r.model };
  }
}

export type AiConfig = {
  enabled: boolean; provider: "anthropic"; model: string; effort: Effort; maxRequestsPerRun: number; monthlyBudgetUsd: number;
  /** Unknown-answer worker: distinct players before an input is sent to the referee. */
  minPlayers: number;
  /** Whether an API key is configured (the key itself is never exposed). */
  hasKey: boolean;
};

export function aiConfig(env: Record<string, string | undefined> = process.env): AiConfig {
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : d);
  const effort = env.AI_EFFORT === "low" || env.AI_EFFORT === "high" ? env.AI_EFFORT : "medium";
  return {
    enabled: !!env.ANTHROPIC_API_KEY && env.AI_ENABLED !== "0",
    provider: "anthropic",
    model: env.AI_MODEL || "claude-opus-5-5",
    effort,
    maxRequestsPerRun: num(env.AI_MAX_REQUESTS_PER_RUN, 50),
    monthlyBudgetUsd: num(env.AI_MONTHLY_BUDGET_USD, 5),
    minPlayers: Math.max(1, Math.round(num(env.AI_MIN_PLAYERS, 2))),
    hasKey: !!env.ANTHROPIC_API_KEY,
  };
}

/** Models the console may choose (priced, so budgets are exact). */
export const MODELS = Object.keys(PRICES);

/** Console overrides (table ai_settings, step 10); null fields fall back to the environment. */
export type AiSettings = {
  enabled: boolean | null; model: string | null; effort: Effort | null; monthly_budget_usd: number | null;
  max_requests_per_run: number | null; min_players: number | null; updated_by: string | null; updated_at: Date | null;
};

export async function loadAiSettings(sql: Sql): Promise<AiSettings | null> {
  try {
    const [r] = await sql<AiSettings[]>`
      select enabled, model, effort, monthly_budget_usd::float as monthly_budget_usd, max_requests_per_run, min_players, updated_by, updated_at
      from ai_settings where id`;
    return r ?? null;
  } catch (e) {
    if ((e as { code?: string }).code === "42P01") return null; // table not migrated yet
    throw e;
  }
}

/** Environment defaults with console overrides. The key always comes from the environment: without it AI stays off. */
export function withSettings(cfg: AiConfig, s: AiSettings | null): AiConfig {
  if (!s) return cfg;
  return {
    ...cfg,
    enabled: cfg.hasKey && (s.enabled ?? cfg.enabled),
    model: s.model && MODELS.includes(s.model) ? s.model : cfg.model,
    effort: s.effort ?? cfg.effort,
    monthlyBudgetUsd: s.monthly_budget_usd ?? cfg.monthlyBudgetUsd,
    maxRequestsPerRun: s.max_requests_per_run ?? cfg.maxRequestsPerRun,
    minPlayers: s.min_players ?? cfg.minPlayers,
  };
}

export async function effectiveAiConfig(sql: Sql, env: Record<string, string | undefined> = process.env): Promise<AiConfig> {
  return withSettings(aiConfig(env), await loadAiSettings(sql));
}

/** A gateway using the console settings over the environment, or null when AI is off. */
export async function gatewayFor(sql: Sql, purpose: Purpose, env: Record<string, string | undefined> = process.env): Promise<Gateway | null> {
  const cfg = await effectiveAiConfig(sql, env);
  if (!cfg.enabled) return null;
  return new Gateway(new AnthropicProvider(cfg.model, cfg.effort), sql, cfg, purpose);
}

export type Purpose = "referee" | "generation" | "explanation" | "other";

export class Gateway {
  requests = 0;
  spent = 0;
  private failuresInRow = 0;

  readonly provider: LlmProvider;
  private readonly sql: Sql;
  private readonly cfg: Pick<AiConfig, "maxRequestsPerRun" | "monthlyBudgetUsd">;
  private readonly purpose: Purpose;
  constructor(provider: LlmProvider, sql: Sql, cfg: Pick<AiConfig, "maxRequestsPerRun" | "monthlyBudgetUsd">, purpose: Purpose) {
    this.provider = provider;
    this.sql = sql;
    this.cfg = cfg;
    this.purpose = purpose;
  }

  get available() {
    return this.failuresInRow < 2;
  }

  async monthSpend(): Promise<number> {
    const [r] = await this.sql<{ usd: string }[]>`select coalesce(sum(cost_usd), 0)::text as usd from ai_usage where created_at >= date_trunc('month', now())`;
    return Number(r.usd);
  }

  private async record(model: string, input: number, output: number, cost: number, ok: boolean) {
    await this.sql`insert into ai_usage (purpose, provider, model, input_tokens, output_tokens, cost_usd, ok)
                   values (${this.purpose}, ${this.provider.name}, ${model}, ${input}, ${output}, ${cost}, ${ok})`;
  }

  async ask<T>(system: string, user: string, jsonSchema: Record<string, unknown>, parser: z.ZodType<T>, maxTokens = 4000): Promise<T> {
    if (!this.available) throw new LlmError("provider disabled for this run after repeated failures");
    if (this.requests >= this.cfg.maxRequestsPerRun) throw new BudgetExceeded(`run request cap reached (${this.cfg.maxRequestsPerRun})`);
    if ((await this.monthSpend()) >= this.cfg.monthlyBudgetUsd) throw new BudgetExceeded(`monthly budget reached ($${this.cfg.monthlyBudgetUsd})`);
    this.requests++;
    let c: Completion;
    try {
      c = await this.provider.completeJson(system, user, jsonSchema, maxTokens);
    } catch (e) {
      this.failuresInRow++;
      await this.record(this.provider.model, 0, 0, 0, false);
      throw e instanceof LlmError ? e : new LlmError(String(e).slice(0, 200));
    }
    const cost = costUsd(c.model, c.inputTokens, c.outputTokens);
    this.spent += cost;
    const parsed = parser.safeParse(c.data);
    await this.record(c.model, c.inputTokens, c.outputTokens, cost, parsed.success);
    if (!parsed.success) {
      this.failuresInRow++;
      throw new LlmError(`output does not match the schema: ${parsed.error.issues[0]?.message ?? "invalid"}`);
    }
    this.failuresInRow = 0;
    return parsed.data;
  }
}

/** A gateway from the environment, or null when AI is disabled (no key). */
export function gatewayFromEnv(sql: Sql, purpose: Purpose, env: Record<string, string | undefined> = process.env): Gateway | null {
  const cfg = aiConfig(env);
  if (!cfg.enabled) return null;
  return new Gateway(new AnthropicProvider(cfg.model, cfg.effort), sql, cfg, purpose);
}
