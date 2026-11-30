"""CLI.

  python3 -m montreallion_etl build [--refresh]          fetch → … → publish data/generated/questions.generated.json
  python3 -m montreallion_etl audit [--before REF]         docs/QUESTION_AUDIT.md (counts, difficulty, duplicates, gaps)
  python3 -m montreallion_etl ingest [--source S ...] [--refresh]   entity + provenance records → etl/out/ingest/*.jsonl
  python3 -m montreallion_etl generate [--no-ai]           preview the generation engine → etl/out/generate/report.md
  python3 -m montreallion_etl map                         public/map/*.geojson layers (phase D)
  python3 -m montreallion_etl review list [--status S] [--template T]
  python3 -m montreallion_etl review show ID
  python3 -m montreallion_etl review approve|reject ID... --reviewer NAME [--note TEXT]
(then `npm run db:seed` loads seed + generated questions into Postgres)
"""

from __future__ import annotations

import argparse
import json
import sys

from . import OUT_DIR


def _candidates() -> list[dict]:
    path = OUT_DIR / "candidates.json"
    if not path.exists():
        sys.exit("no candidates yet — run `python3 -m montreallion_etl build` first")
    return json.loads(path.read_text("utf-8"))


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(prog="montreallion_etl")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--refresh", action="store_true", help="re-download all sources (ignores cache)")
    sub.add_parser("map")
    gen = sub.add_parser("generate")
    gen.add_argument("--no-ai", action="store_true", help="skip the optional LLM drafting step")
    ing = sub.add_parser("ingest")
    ing.add_argument("--source", action="append", help="limit to a source (repeatable); default all")
    ing.add_argument("--refresh", action="store_true", help="re-download (ignores cache)")
    au = sub.add_parser("audit")
    au.add_argument("--before", default="HEAD", help="git ref for the 'before' counts")
    r = sub.add_parser("review")
    r.add_argument("action", choices=["list", "show", "approve", "reject"])
    r.add_argument("ids", nargs="*")
    r.add_argument("--status")
    r.add_argument("--template")
    r.add_argument("--reviewer")
    r.add_argument("--note", default="")
    a = ap.parse_args(argv)

    if a.cmd == "build":
        from .pipeline import build

        stats = build(refresh=a.refresh)
        print(json.dumps({k: v for k, v in stats.items() if k != "seed_report"}))
        return

    if a.cmd == "ingest":
        from .ingest import run

        stats = run(a.source, refresh=a.refresh)
        if not a.source:  # cross-source links need every source's output
            from .linking import run as link

            stats["linking"] = link()
        if any(v.get("status") != "ok" for v in stats.values()):
            sys.exit(1)
        return

    if a.cmd == "generate":
        # Preview only: duplicates are checked against the last build's template questions and the seed.
        from .generate import existing_keysets, keyset, run_engine, write_report

        existing = [(c["id"], keyset(c["answers"][i]["en"] for i in range(len(c["answers"]))))
                    for c in _candidates() if not c["generator"]["template"].startswith("engine-")]
        existing += existing_keysets([])
        cands, stats = run_engine(existing, gateway=None if a.no_ai else "config")
        print(f"wrote {write_report(cands, stats)}")
        return

    if a.cmd == "audit":
        from .audit import audit

        print(audit(a.before))
        return

    if a.cmd == "map":
        from .mapdata import build_map
        from .pipeline import load_context

        print(json.dumps(build_map(load_context(log=lambda *x: None))))
        return

    cands = _candidates()
    if a.action == "list":
        for c in cands:
            st = "rejected" if c["issues"] else c["reviewStatus"]
            if (a.status and st != a.status) or (a.template and c["generator"]["template"] != a.template):
                continue
            print(f"{st:10} {len(c['answers']):4} answers  {c['id']}")
    elif a.action == "show":
        for c in cands:
            if c["id"] in a.ids:
                print(json.dumps(c, ensure_ascii=False, indent=1))
    else:
        if not a.reviewer:
            sys.exit("--reviewer is required (a human name or handle)")
        from .review import decide

        done = decide(a.ids, "approved" if a.action == "approve" else "rejected", a.reviewer, a.note, cands)
        print(f"{'approved' if a.action == 'approve' else 'rejected'} {len(done)}; re-run `build` to publish")


if __name__ == "__main__":
    main()
