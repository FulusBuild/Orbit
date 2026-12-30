#!/usr/bin/env python3
"""Score a human-adjudicated ORBIT extraction benchmark run."""
from __future__ import annotations
import argparse, json, sys, math
from pathlib import Path

VALID_ORIGINS = {"stated", "inferred", "user_written"}
REQUIRED = {"candidate_id", "document_id", "content", "source_passage_id", "category", "origin", "confidence"}

def load_jsonl(path: Path):
    rows, errors = [], []
    for n, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip(): continue
        try:
            row = json.loads(line)
            if not isinstance(row, dict): raise ValueError("each line must be a JSON object")
            rows.append(row)
        except Exception as exc: errors.append(f"{path}:{n}: {exc}")
    return rows, errors

def wilson(k: int, n: int, z: float = 1.96):
    if not n: return (0.0, 0.0)
    p = k / n; d = 1 + z*z/n
    c = (p + z*z/(2*n))/d
    m = z*math.sqrt((p*(1-p)+z*z/(4*n))/n)/d
    return max(0.0,c-m), min(1.0,c+m)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gold", required=True, type=Path)
    ap.add_argument("--predictions", required=True, type=Path)
    ap.add_argument("--judgments", required=True, type=Path)
    a = ap.parse_args()
    gold, ge = load_jsonl(a.gold); pred, pe = load_jsonl(a.predictions); judg, je = load_jsonl(a.judgments)
    errors = ge + pe + je
    if errors: print("\n".join(errors), file=sys.stderr); return 2
    gids = [x.get("gold_id") for x in gold]
    if any(not isinstance(x,str) or not x for x in gids) or len(set(gids)) != len(gids):
        print("Gold set contains missing or duplicate gold_id values", file=sys.stderr); return 2
    pids = [x.get("candidate_id") for x in pred]
    if any(not isinstance(x,str) or not x for x in pids) or len(set(pids)) != len(pids):
        print("Predictions contain missing or duplicate candidate_id values", file=sys.stderr); return 2
    byid = {x["candidate_id"]:x for x in pred}
    jd = {}
    for j in judg:
        cid=j.get("candidate_id")
        if cid in jd: print(f"Duplicate judgment for {cid}",file=sys.stderr); return 2
        jd[cid]=j
    if set(byid) != set(jd):
        print(f"Adjudication mismatch: missing={sorted(set(byid)-set(jd))}, unknown={sorted(set(jd)-set(byid))}",file=sys.stderr); return 2
    valid=0
    for p in pred:
        c=p.get("confidence")
        ok=REQUIRED.issubset(p) and isinstance(p.get("content"),str) and bool(p["content"].strip())
        ok=ok and p.get("origin") in VALID_ORIGINS and isinstance(c,(int,float)) and 0 <= c <= 1
        ok=ok and isinstance(p.get("source_passage_id"),str) and bool(p["source_passage_id"])
        valid += bool(ok)
    if any(j.get("supported") not in (True,False) for j in judg):
        print("Every judgment must set supported to a boolean",file=sys.stderr); return 2
    if any(j.get("source_attribution_correct") not in (True,False) for j in judg):
        print("Every candidate requires a boolean source attribution judgment",file=sys.stderr); return 2
    supported=[j for j in judg if j["supported"]]
    if any(j.get("matched_gold_id") not in gids for j in supported):
        print("Supported candidate has invalid matched_gold_id",file=sys.stderr); return 2
    matched={j["matched_gold_id"] for j in supported}
    n=len(pred); ng=len(gold); precision=len(supported)/n if n else 0
    recall=len(matched)/ng if ng else 0; unsupported=n-len(supported)
    attr=sum(j["source_attribution_correct"] for j in judg)
    pci=wilson(len(supported),n); rci=wilson(len(matched),ng)
    print(f"gold_items={ng}\npredictions={n}")
    print(f"candidate_precision={precision:.4f} ({len(supported)}/{n}), 95%_wilson_ci=[{pci[0]:.4f},{pci[1]:.4f}]")
    print(f"candidate_recall={recall:.4f} ({len(matched)}/{ng}), 95%_wilson_ci=[{rci[0]:.4f},{rci[1]:.4f}]")
    print(f"unsupported_rate={(unsupported/n if n else 0):.4f} ({unsupported}/{n})")
    print(f"schema_validity={(valid/n if n else 0):.4f} ({valid}/{n})")
    print(f"source_attribution_accuracy={(attr/n if n else 0):.4f} ({attr}/{n})")
    print("Note: duplicate detection precision and processing success require separate labelled/run-level reports.")
    return 0

if __name__ == "__main__": raise SystemExit(main())
