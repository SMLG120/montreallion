"""Provider-independent LLM gateway for offline ETL work (Montréallion 2.0, step 6).

The engine never calls a provider directly. It calls `Gateway.ask(system, user, schema)` and gets back
a dict that has been checked against the JSON schema. The gateway:

  * enforces per-run request and spend caps plus a monthly spend cap. Spend comes from a usage ledger
    (`etl/out/generate/ai_usage.jsonl`), one JSON line per call;
  * logs every call to that ledger, failed calls included;
  * stops calling after two failures in a row (no credentials, provider down), so a run finishes
    deterministically instead of failing.

Providers implement `complete_json`. `AnthropicProvider` uses the official SDK (`pip install -r
etl/requirements-ai.txt`). The SDK is imported lazily, so the rest of the ETL stays standard-library only
and the AI step is simply skipped where the SDK or a key is missing. Secrets come only from the environment
(`ANTHROPIC_API_KEY`, or a profile from `ant auth login`).
"""

from __future__ import annotations

import json
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Protocol

# USD per million tokens (input, output). Unknown models are priced at the highest listed rate, so a
# budget check never under-counts.
PRICES: dict[str, tuple[float, float]] = {
    "claude-opus-5-5": (4.0, 20.0),
    "claude-sonnet-5-5": (2.0, 10.0),
    "claude-haiku-5-5": (0.10, 0.50),
    "claude-opus-5": (5.0, 25.0),
    "claude-opus-4-8": (5.0, 25.0),
}
MAX_PRICE = max(PRICES.values())


class LLMError(Exception):
    """The call failed or returned unusable output; the caller falls back to deterministic behaviour."""


class BudgetExceeded(LLMError):
    pass


@dataclass
class Completion:
    data: Any
    input_tokens: int
    output_tokens: int
    model: str
    provider: str


class Provider(Protocol):
    name: str
    model: str

    def complete_json(self, system: str, user: str, schema: dict, max_tokens: int) -> Completion: ...


def cost_usd(model: str, input_tokens: int, output_tokens: int) -> float:
    pin, pout = PRICES.get(model, MAX_PRICE)
    return round((input_tokens * pin + output_tokens * pout) / 1_000_000, 6)


class AnthropicProvider:
    """Claude via the official Anthropic SDK with structured JSON output (`output_config.format`)."""

    name = "anthropic"

    def __init__(self, model: str = "claude-opus-5-5", effort: str = "medium", client: Any = None):
        self.model, self.effort = model, effort
        if client is None:
            try:
                import anthropic  # optional dependency: etl/requirements-ai.txt
            except ImportError as e:
                raise LLMError("the anthropic SDK is not installed (pip install -r etl/requirements-ai.txt)") from e
            self._sdk = anthropic
            client = anthropic.Anthropic(max_retries=4)  # SDK retries 408/409/429/5xx and connection errors with back-off
        else:
            self._sdk = None
        self.client = client

    def complete_json(self, system: str, user: str, schema: dict, max_tokens: int) -> Completion:
        try:
            r = self.client.beta.messages.create(
                model=self.model,
                max_tokens=max_tokens,
                system=system,
                messages=[{"role": "user", "content": user}],
                output_config={"effort": self.effort, "format": {"type": "json_schema", "schema": schema}},
                # Re-run a policy decline on a fallback model chosen by the API (opt-in, recorded in r.model).
                betas=["server-side-fallback-2026-07-01"],
                fallbacks="default",
            )
        except Exception as e:  # SDK errors (status, connection, auth) already retried where retryable
            if self._sdk is not None and not isinstance(e, self._sdk.APIError):
                raise
            raise LLMError(f"{type(e).__name__}: {str(e)[:200]}") from e
        usage = getattr(r, "usage", None)
        tin, tout = getattr(usage, "input_tokens", 0) or 0, getattr(usage, "output_tokens", 0) or 0
        if r.stop_reason == "refusal":
            raise LLMError("the model declined the request")
        if r.stop_reason == "max_tokens":
            raise LLMError("output truncated at max_tokens")
        text = next((b.text for b in r.content if getattr(b, "type", "") == "text"), None)
        if text is None:
            raise LLMError("no text block in the response")
        try:
            data = json.loads(text)
        except json.JSONDecodeError as e:
            raise LLMError(f"invalid JSON: {e}") from e
        return Completion(data, tin, tout, getattr(r, "model", self.model), self.name)


# ---------------------------------------------------------------- schema check (the subset our schemas use)
def check_schema(value: Any, schema: dict, path: str = "$") -> list[str]:
    """Checks types, required/additionalProperties, enum, string/array length and integer/number bounds."""
    t = schema.get("type")
    errs: list[str] = []
    ok = {
        "object": isinstance(value, dict),
        "array": isinstance(value, list),
        "string": isinstance(value, str),
        "integer": isinstance(value, int) and not isinstance(value, bool),
        "number": isinstance(value, (int, float)) and not isinstance(value, bool),
        "boolean": isinstance(value, bool),
    }.get(t, True)
    if not ok:
        return [f"{path}: expected {t}"]
    if "enum" in schema and value not in schema["enum"]:
        errs.append(f"{path}: not one of {schema['enum']}")
    if t == "object":
        props = schema.get("properties", {})
        errs += [f"{path}.{k}: required" for k in schema.get("required", []) if k not in value]
        if schema.get("additionalProperties") is False:
            errs += [f"{path}.{k}: not allowed" for k in value if k not in props]
        for k, v in value.items():
            if k in props:
                errs += check_schema(v, props[k], f"{path}.{k}")
    elif t == "array":
        if len(value) > schema.get("maxItems", len(value)):
            errs.append(f"{path}: more than {schema['maxItems']} items")
        for i, v in enumerate(value):
            errs += check_schema(v, schema.get("items", {}), f"{path}[{i}]")
    elif t == "string":
        if len(value) < schema.get("minLength", 0) or len(value) > schema.get("maxLength", len(value)):
            errs.append(f"{path}: length {len(value)} outside the allowed range")
    elif t in ("integer", "number"):
        if value < schema.get("minimum", value) or value > schema.get("maximum", value):
            errs.append(f"{path}: {value} out of range")
    return errs


# ---------------------------------------------------------------- budgets + ledger
@dataclass
class Budget:
    max_requests_per_run: int = 40
    max_usd_per_run: float = 1.0
    max_usd_per_month: float = 5.0


@dataclass
class Gateway:
    provider: Provider
    budget: Budget
    ledger: Path
    purpose: str = "generation"
    clock: Callable[[], float] = time.time
    requests: int = 0
    spent: float = 0.0
    failures_in_row: int = 0
    log: list[str] = field(default_factory=list)

    @property
    def available(self) -> bool:
        return self.failures_in_row < 2

    def month_spend(self) -> float:
        month = time.strftime("%Y-%m", time.gmtime(self.clock()))
        if not self.ledger.exists():
            return 0.0
        total = 0.0
        for line in self.ledger.read_text("utf-8").splitlines():
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if str(row.get("at", "")).startswith(month):
                total += float(row.get("cost_usd", 0))
        return total

    def _record(self, model: str, tin: int, tout: int, cost: float, ok: bool, error: str | None = None) -> None:
        self.ledger.parent.mkdir(parents=True, exist_ok=True)
        row = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(self.clock())), "purpose": self.purpose, "provider": self.provider.name,
               "model": model, "input_tokens": tin, "output_tokens": tout, "cost_usd": cost, "ok": ok, **({"error": error} if error else {})}
        with self.ledger.open("a", encoding="utf-8") as f:
            f.write(json.dumps(row) + "\n")

    def ask(self, system: str, user: str, schema: dict, max_tokens: int = 2000) -> Any:
        if not self.available:
            raise LLMError("provider disabled for this run after repeated failures")
        b = self.budget
        if self.requests >= b.max_requests_per_run:
            raise BudgetExceeded(f"run request cap reached ({b.max_requests_per_run})")
        if self.spent >= b.max_usd_per_run:
            raise BudgetExceeded(f"run budget reached (${b.max_usd_per_run})")
        if self.month_spend() >= b.max_usd_per_month:
            raise BudgetExceeded(f"monthly budget reached (${b.max_usd_per_month})")
        self.requests += 1
        try:
            c = self.provider.complete_json(system, user, schema, max_tokens)
        except LLMError as e:
            self.failures_in_row += 1
            self._record(self.provider.model, 0, 0, 0.0, False, str(e)[:200])
            raise
        cost = cost_usd(c.model, c.input_tokens, c.output_tokens)
        self.spent += cost
        errs = check_schema(c.data, schema)
        self._record(c.model, c.input_tokens, c.output_tokens, cost, not errs, "; ".join(errs)[:200] if errs else None)
        if errs:
            self.failures_in_row += 1
            raise LLMError("output does not match the schema: " + "; ".join(errs[:3]))
        self.failures_in_row = 0
        return c.data


def from_config(ai: dict, ledger: Path, purpose: str = "generation", log: Callable[[str], None] = print) -> Gateway | None:
    """A gateway from the `ai` config block, or None (AI step skipped) when disabled or unavailable."""
    if not ai.get("enabled"):
        log("AI drafting: disabled in config")
        return None
    provider_name = ai.get("provider", "anthropic")
    try:
        if provider_name == "anthropic":
            provider: Provider = AnthropicProvider(ai.get("model", "claude-opus-5-5"), ai.get("effort", "medium"))
        else:
            raise LLMError(f"unknown provider {provider_name!r}")
    except LLMError as e:
        log(f"AI drafting: skipped ({e})")
        return None
    b = ai.get("budget", {})
    budget = Budget(int(b.get("max_requests_per_run", 40)), float(b.get("max_usd_per_run", 1.0)), float(b.get("max_usd_per_month", 5.0)))
    return Gateway(provider, budget, ledger, purpose)
