#!/usr/bin/env python3
"""对正式 raw_runs.csv 与 summary.csv 做逐组合重算校验。

用途：证明 F1–F7 的均值/标准差确实可由原始逐局数据复现，而不是只在绘图脚本中
相信一份二次汇总。summary.csv 的数值显示到三位小数，因此期望最大绝对残差不超过
0.0005；每个组合重算后按三位小数舍入，应与正式汇总逐项完全一致。
"""

from __future__ import annotations

import argparse
import csv
import statistics
from collections import defaultdict
from pathlib import Path


def load(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def main() -> None:
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument("--raw", type=Path, default=here.parent / "results/formal_archive/raw_runs.csv")
    parser.add_argument("--summary", type=Path, default=here.parent / "results/formal_archive/summary.csv")
    args = parser.parse_args()

    raw, summary = load(args.raw), load(args.summary)
    assert len(raw) == 1540, len(raw)
    assert len(summary) == 77, len(summary)
    grouped: dict[tuple[str, str, str], list[dict[str, str]]] = defaultdict(list)
    for row in raw:
        grouped[(row["groupId"], row["scenarioId"], row["variantTag"])].append(row)
    assert len(grouped) == 77 and all(len(v) == 20 for v in grouped.values())

    raw_cols = set(raw[0])
    compared = matched = 0
    max_mean_diff = max_sd_diff = 0.0
    worst: tuple[float, str] | None = None
    for sm in summary:
        key = (sm["groupId"], sm["scenarioId"], sm["variantTag"])
        rows = grouped[key]
        for field in sm:
            if field.endswith("_mean"):
                col = field.removesuffix("_mean")
                stat, summary_col = "mean", field
            elif field.endswith("_std"):
                col = field.removesuffix("_std")
                stat, summary_col = "sd", field
            else:
                continue
            if col not in raw_cols:
                continue
            values = [float(r[col]) for r in rows]
            computed = sum(values) / len(values) if stat == "mean" else statistics.stdev(values)
            expected = float(sm[summary_col])
            diff = abs(computed - expected)
            compared += 1
            # 汇总文件保留三位小数，用同一显示精度舍入后必须完全相等。
            matched += int(f"{computed:.3f}" == f"{expected:.3f}")
            if stat == "mean":
                max_mean_diff = max(max_mean_diff, diff)
            else:
                max_sd_diff = max(max_sd_diff, diff)
            if worst is None or diff > worst[0]:
                worst = (diff, f"{key}/{stat}/{col}: computed={computed:.9f}, summary={expected:.3f}")

    assert matched == compared, f"舍入后仍有 {compared - matched} 项不匹配"
    print(f"formal_rows={len(raw)} matrix_cells={len(grouped)} sample_count={len(raw) // len(grouped)}")
    print(f"stats_compared={compared} rounded_3dp_exact_match={matched}/{compared}")
    print(f"max_abs_mean_diff={max_mean_diff:.9f} max_abs_sd_diff={max_sd_diff:.9f}")
    print(f"worst={worst[1] if worst else 'n/a'}")


if __name__ == "__main__":
    main()
