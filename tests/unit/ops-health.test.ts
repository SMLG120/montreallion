import { describe, expect, it } from "vitest";
import { assess, report, THRESHOLDS, type OpsSnapshot } from "@/lib/server/ops-health";

const AT = new Date("2026-12-01T12:00:00Z");
const ago = (d: number) => new Date(AT.getTime() - d * 86_400_000);
const M = ["20261121000001_core_schema.sql", "20261130000004_admin_console.sql"];

function snap(over: Partial<OpsSnapshot> = {}): OpsSnapshot {
  return {
    at: AT,
    migrations: { applied: M, files: M },
    questions: { approved: 345, inReview: 30, byCategory: [{ category: "transit", approved: 50 }, { category: "parks", approved: 45 }] },
    sources: [{ id: "wikidata", enabled: true, records: 900, lastRetrieved: ago(3), lastJobStatus: "succeeded" }],
    failedJobs: [],
    queuedRequests: [],
    queue: { open: 2, oldestOpen: ago(1) },
    workerLag: { unread: 0, oldest: null },
    outdatedAnswers: 0,
    ai: { enabled: true, hasKey: true, spentUsd: 0.4, budgetUsd: 5, requests: 10, failures: 0 },
    ...over,
  };
}
const levels = (s: OpsSnapshot) => assess(s).filter((f) => f.level !== "info");

describe("operations health check", () => {
  it("a healthy system has no errors or warnings", () => {
    expect(levels(snap())).toEqual([]);
    expect(report(assess(snap()), snap())).toContain("All clear.");
  });

  it("pending migrations are a warning, never an automatic action", () => {
    const f = levels(snap({ migrations: { applied: M.slice(0, 1), files: M } }));
    expect(f).toEqual([expect.objectContaining({ level: "warn", area: "schema", message: expect.stringContaining("20261130000004_admin_console.sql") })]);
    expect(f[0].message).toContain("never automatic");
  });

  it("missing tables (migration pending) are reported, not crashed on", () => {
    const f = levels(snap({ sources: "missing", failedJobs: "missing", queuedRequests: "missing", queue: "missing", workerLag: "missing", outdatedAnswers: "missing", ai: "missing" }));
    expect(f.map((x) => x.level)).toEqual(["warn", "warn"]);
  });

  it("errors: too few questions, a failed source, an unfulfilled refresh, a stalled worker", () => {
    expect(levels(snap({ questions: { approved: 5, inReview: 0, byCategory: [] } }))[0]).toMatchObject({ level: "error", area: "questions" });
    expect(levels(snap({ sources: [{ id: "osm", enabled: true, records: 10, lastRetrieved: ago(1), lastJobStatus: "failed" }] }))).toEqual([
      expect.objectContaining({ level: "error", area: "sources" }),
    ]);
    expect(levels(snap({ queuedRequests: [{ source: "osm", createdAt: ago(THRESHOLDS.queuedRequestDays) }] }))[0]).toMatchObject({ level: "error", area: "ingestion" });
    expect(levels(snap({ queuedRequests: [{ source: "osm", createdAt: ago(0.5) }] }))).toEqual([]);
    expect(levels(snap({ workerLag: { unread: 12, oldest: ago(3) } }))[0]).toMatchObject({ level: "error", area: "unknown answers" });
  });

  it("warnings: stale source, failed jobs, old review queue, outdated answers, AI budget, category imbalance", () => {
    const f = levels(
      snap({
        sources: [{ id: "wikipedia", enabled: true, records: 10, lastRetrieved: ago(THRESHOLDS.staleDays + 1), lastJobStatus: "succeeded" }],
        failedJobs: [{ source: "osm", finishedAt: ago(1), error: "timeout" }],
        queue: { open: 9, oldestOpen: ago(THRESHOLDS.openQueueDays + 1) },
        outdatedAnswers: 4,
        ai: { enabled: true, hasKey: true, spentUsd: 4.5, budgetUsd: 5, requests: 100, failures: 1 },
        questions: { approved: 100, inReview: 0, byCategory: [{ category: "transit", approved: 90 }, { category: "sports", approved: 10 }] },
      }),
    );
    expect(f.every((x) => x.level === "warn")).toBe(true);
    expect(f.map((x) => x.area).sort()).toEqual(["ai", "balance", "freshness", "ingestion", "sources", "unknown answers"]);
  });

  it("disabled sources are not checked; the report never includes secrets", () => {
    expect(levels(snap({ sources: [{ id: "osm", enabled: false, records: 0, lastRetrieved: null, lastJobStatus: "failed" }] }))).toEqual([]);
    const md = report(assess(snap()), snap());
    expect(md).not.toMatch(/postgres:\/\/|sk-ant|ANTHROPIC_API_KEY=/);
  });
});
