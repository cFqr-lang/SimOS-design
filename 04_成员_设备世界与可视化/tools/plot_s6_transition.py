#!/usr/bin/env python3
"""Plot F4 S6 phase transition curves from sampled trace CSV."""

from __future__ import annotations

import argparse
import csv
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np


CM = 1 / 2.54
G4 = "#D55E00"
SLOW = "#0072B2"
FAST = "#E69F00"
A1 = "#555555"
DARK = "#222222"


def configure(ppt: bool = False) -> None:
    plt.rcParams.update({
        "font.family": "serif",
        "font.serif": ["Times New Roman", "SimSun"],
        "mathtext.fontset": "stix",
        "axes.unicode_minus": False,
        "font.size": 14 if ppt else 9,
        "axes.labelsize": 14 if ppt else 9.5,
        "xtick.labelsize": 13 if ppt else 9,
        "ytick.labelsize": 13 if ppt else 9,
        "legend.fontsize": 12 if ppt else 9,
        "legend.frameon": False,
        "axes.linewidth": 0.8,
        "xtick.direction": "in", "ytick.direction": "in",
        "xtick.top": True, "ytick.right": True,
        "pdf.fonttype": 42, "ps.fonttype": 42,
        "savefig.facecolor": "white",
    })


def load_trace(path: Path) -> dict[tuple[str, int], dict[str, np.ndarray]]:
    out: dict[tuple[str, int], dict[str, list]] = {}
    with path.open(encoding="utf-8", newline="") as f:
        for r in csv.DictReader(f):
            key = (r["groupId"], int(r["seed"]))
            bucket = out.setdefault(key, {"tick": [], "fast": [], "slow": []})
            bucket["tick"].append(int(r["tick"]))
            bucket["fast"].append(int(r["pFastPermille"]))
            bucket["slow"].append(int(r["pSlowPermille"]))
    result = {}
    for key, bucket in out.items():
        result[key] = {k: np.asarray(v) for k, v in bucket.items()}
    assert len(result) == 40, f"应含40条轨迹，实测{len(result)}"
    return result


def aggregate(trace, group: str, metric: str) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    stacks = [trace[(group, seed)][metric] for seed in range(2026001, 2026021)]
    arr = np.stack(stacks)
    return arr.mean(axis=0), arr.std(axis=0, ddof=1), trace[(group, 2026001)]["tick"]


def paper(trace, out_dir: Path) -> None:
    configure()
    mean_fast, sd_fast, ticks = aggregate(trace, "G4_OURS", "fast")
    mean_slow, sd_slow, _ = aggregate(trace, "G4_OURS", "slow")
    a1_fast, _, _ = aggregate(trace, "A1_NO_PROFILE", "fast")
    a1_slow, _, _ = aggregate(trace, "A1_NO_PROFILE", "slow")
    fig, axes = plt.subplots(2, 1, figsize=(15 * CM, 8.0 * CM), sharex=False)
    panels = [
        (axes[0], (4800, 7600), FAST, mean_fast, sd_fast, a1_fast, 5000, 1788.4, "P(FAST) (‰)", "切换至 FAST（真值）", "(a)"),
        (axes[1], (11800, 15800), SLOW, mean_slow, sd_slow, a1_slow, 12000, 3010.1, "P(SLOW) (‰)", "切换至 SLOW（真值）", "(b)"),
    ]
    for ax, (lo, hi), target_color, gmean, gsd, a1mean, switch, lag, ylabel, switch_text, letter in panels:
        mask = (ticks >= lo) & (ticks <= hi)
        x = ticks[mask]
        # True phase background only, never visible to the estimator.
        if switch == 5000:
            ax.axvspan(lo, switch, color=SLOW, alpha=0.06, linewidth=0)
            ax.axvspan(switch, hi, color=FAST, alpha=0.08, linewidth=0)
        else:
            ax.axvspan(lo, switch, color=FAST, alpha=0.08, linewidth=0)
            ax.axvspan(switch, hi, color=SLOW, alpha=0.06, linewidth=0)
        ax.fill_between(x, gmean[mask] - gsd[mask], gmean[mask] + gsd[mask], color=G4, alpha=0.18, linewidth=0)
        ax.plot(x, gmean[mask], color=G4, linewidth=1.5, label="G4（在线学习）")
        ax.plot(x, a1mean[mask], color=A1, linestyle=":", linewidth=1.2, label="A1（关在线学习，未翻转）")
        ax.axvline(switch, color="#555555", linestyle="-.", linewidth=0.9)
        ax.axvline(switch + lag, color=DARK, linestyle="--", linewidth=0.9)
        ax.text(switch + 45, 1010, switch_text, ha="left", va="top", fontsize=9, fontfamily="SimSun", color="#444444")
        ax.text(switch + lag - 35, 850, f"平均翻转滞后 {lag:.1f} tick", ha="right", va="top", fontsize=9, fontfamily="SimSun")
        ax.set_xlim(lo, hi)
        ax.set_ylim(0, 1050)
        ax.set_yticks([0, 250, 500, 750, 1000])
        ax.set_ylabel(ylabel, fontfamily="SimSun")
        ax.set_xlabel("时间 (tick)", fontfamily="SimSun")
        ax.set_title(letter, loc="left", fontsize=9.5, fontfamily="Times New Roman", pad=3)
        for s in ax.spines.values():
            s.set_linewidth(0.8)
    handles, labels = axes[0].get_legend_handles_labels()
    fig.legend(handles, labels, loc="lower center", bbox_to_anchor=(0.5, 0.015),
               ncol=2, prop={"family": "SimSun"}, handlelength=2.4)
    # 顶部为两个子图的 (a)/(b) 编号预留独立标题带；否则 Times New Roman 的上伸部
    # 会贴到完整画布上缘，无裁边保存时会显得被切平。
    fig.subplots_adjust(left=0.105, right=0.99, bottom=0.22, top=0.93, hspace=0.58)
    out_dir.mkdir(parents=True, exist_ok=True)
    base = out_dir / "fig_f4_s6_phase_transition"
    # 报告图按 15.0 cm 通栏物理宽度交付。这里保存完整画布，不用 tight 裁边，
    # 否则裁掉外层留白后 PNG/PDF 会缩成 14.67 cm，插入 Word 后字号也随之偏离标称值。
    fig.savefig(base.with_suffix(".pdf"), facecolor="white")
    fig.savefig(base.with_suffix(".png"), dpi=600, facecolor="white")
    plt.close(fig)


def ppt(trace, out_dir: Path) -> None:
    configure(True)
    fast, _, ticks = aggregate(trace, "G4_OURS", "fast")
    slow, _, _ = aggregate(trace, "G4_OURS", "slow")
    fig, ax = plt.subplots(figsize=(10, 5.6))
    ax.plot(ticks, fast, color=FAST, linewidth=2.0, label="P(FAST)")
    ax.plot(ticks, slow, color=SLOW, linewidth=2.0, label="P(SLOW)")
    # Phase truth step, deliberately displayed as an offline reference.
    truth = np.full_like(ticks, 850, dtype=float)
    truth[(ticks >= 5000) & (ticks < 12000)] = 150
    ax.plot(ticks, truth, color="#555555", linestyle="--", linewidth=1.5, label="真实相位（离线标注）")
    ax.axvline(5000, color="#555555", linestyle="-.", linewidth=1)
    ax.axvline(12000, color="#555555", linestyle="-.", linewidth=1)
    ax.set_xlim(0, 20000)
    ax.set_ylim(0, 1050)
    ax.set_xlabel("时间 (tick)", fontfamily="SimSun")
    ax.set_ylabel("寿命档概率 (‰)", fontfamily="SimSun")
    ax.legend(ncol=3, loc="best", prop={"family": "SimSun"})
    ax.set_title("S6 在线寿命概率与两次相位切换", fontsize=18, fontfamily="SimSun", pad=10)
    for s in ax.spines.values():
        s.set_linewidth(0.8)
    fig.subplots_adjust(left=0.1, right=0.98, bottom=0.16, top=0.9)
    out_dir.mkdir(parents=True, exist_ok=True)
    base = out_dir / "fig_f4_s6_phase_transition_full"
    fig.savefig(base.with_suffix(".pdf"), bbox_inches="tight", pad_inches=0.03)
    fig.savefig(base.with_suffix(".png"), dpi=220, bbox_inches="tight", pad_inches=0.03)
    plt.close(fig)


def main() -> None:
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument("--csv", type=Path, default=here.parent / "results/phase_trace_s6_g4_a1.csv")
    parser.add_argument("--out-dir", type=Path, default=here.parent / "results")
    args = parser.parse_args()
    trace = load_trace(args.csv)
    paper(trace, args.out_dir / "paper_figures")
    ppt(trace, args.out_dir / "ppt_figures")
    for group, metric in [("A1_NO_PROFILE", "fast"), ("A1_NO_PROFILE", "slow")]:
        mean, _, _ = aggregate(trace, group, metric)
        print(f"[F4] {group} {metric} 末端100tick均值 = {mean[-100:].mean():.1f}‰")


if __name__ == "__main__":
    main()
