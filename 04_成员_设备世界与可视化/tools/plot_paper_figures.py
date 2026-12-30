#!/usr/bin/env python3
"""Generate report/PPT experiment figures F1-F3, F5-F7 from formal raw CSV.

All values are computed from raw_runs.csv.  No experiment mean is handwritten.
"""

from __future__ import annotations

import argparse
import csv
import statistics
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np


CM = 1 / 2.54
C = {
    "G1": "#56B4E9", "G2": "#7F8C8D", "G3": "#009E73",
    "G4": "#D55E00", "G5": "#BFBFBF", "G6": "#CC79A7",
    "A1": "#7F8C8D", "A5": "#56B4E9", "ABL": "#A6B8C8",
    "DARK": "#222222",
}
EXPECTED_SEEDS = list(range(2026001, 2026021))


def configure(ppt: bool) -> None:
    plt.rcParams.update({
        "font.family": "serif",
        "font.serif": ["Times New Roman", "SimSun"],
        "mathtext.fontset": "stix",
        "axes.unicode_minus": False,
        "font.size": 13 if ppt else 9,
        "axes.labelsize": 14 if ppt else 9.5,
        "xtick.labelsize": 13 if ppt else 9,
        "ytick.labelsize": 13 if ppt else 9,
        "legend.fontsize": 12 if ppt else 9,
        "legend.frameon": False,
        "axes.linewidth": 0.8,
        "lines.linewidth": 1.3,
        "lines.markersize": 5 if ppt else 4,
        "xtick.direction": "in",
        "ytick.direction": "in",
        "xtick.top": True,
        "ytick.right": True,
        "pdf.fonttype": 42,
        "ps.fonttype": 42,
        "savefig.facecolor": "white",
    })


def load_rows(path: Path) -> list[dict[str, str]]:
    with path.open(encoding="utf-8-sig", newline="") as f:
        rows = list(csv.DictReader(f))
    assert len(rows) == 1540, f"正式全量行数应为1540，实测{len(rows)}"
    cols = set(rows[0])
    required = {
        "groupId", "scenarioId", "seed", "variantTag", "meanStrandedBytes",
        "strandedByteTicksPerFreedBlock", "admissionRatePermille",
        "blocksFreedCount", "oomRejectCount", "slabPagesRecycled", "movedSlots",
        "compactCpuTicksSpent",
    }
    assert required <= cols, f"缺少列: {sorted(required - cols)}"
    return rows


def pick(rows: list[dict[str, str]], group: str, scenario: str, tag: str = "") -> list[dict[str, str]]:
    out = [r for r in rows if r["groupId"] == group and r["scenarioId"] == scenario and r["variantTag"] == tag]
    assert len(out) == 20, f"{group}/{scenario}/{tag} 应为20局，实测{len(out)}"
    out.sort(key=lambda r: int(r["seed"]))
    assert [int(r["seed"]) for r in out] == EXPECTED_SEEDS
    return out


def vals(rows: list[dict[str, str]], col: str) -> list[float]:
    return [float(r[col]) for r in rows]


def mean_sd(rows: list[dict[str, str]], col: str) -> tuple[float, float]:
    x = vals(rows, col)
    return sum(x) / len(x), statistics.stdev(x)


def polish(ax, *, bottom_zero: bool = False) -> None:
    for spine in ax.spines.values():
        spine.set_linewidth(0.8)
    ax.tick_params(which="both", direction="in", top=True, right=True)
    if bottom_zero:
        ax.set_ylim(bottom=0)


def save(fig, name: str, out_paper: Path, out_ppt: Path, ppt: bool) -> None:
    folder = out_ppt if ppt else out_paper
    folder.mkdir(parents=True, exist_ok=True)
    # 报告版必须保持画布本身的 15.0 cm 物理宽度。若使用 bbox_inches="tight"，
    # 裁边会按内容外接框重新定义页面宽度，既可能略小于 15 cm，也可能因文字外溢而变宽；
    # 因此这里保留完整画布，所有标签位置由 subplots_adjust 预留的安全边距控制。
    fig.savefig(folder / f"{name}.pdf", format="pdf", facecolor="white")
    fig.savefig(folder / f"{name}.png", dpi=220 if ppt else 600, facecolor="white")
    plt.close(fig)


def add_ppt_title(fig, text: str, ppt: bool) -> None:
    if ppt:
        fig.suptitle(text, fontsize=18, fontfamily="SimSun", y=0.985)


def bar_panel(ax, rows, groups, labels, colors, col, ylabel, *, integer_labels=False, ymax=None,
              annotate=True, label_indices=None):
    means, sds = zip(*(mean_sd(rows[g], col) for g in groups))
    x = np.arange(len(groups))
    ax.bar(x, means, yerr=sds, color=colors, width=0.68, edgecolor="#444444", linewidth=0.45,
           error_kw={"elinewidth": 0.8, "capsize": 2.5, "capthick": 0.8, "ecolor": "#222222"})
    ax.set_xticks(x, labels)
    ax.set_ylabel(ylabel, fontfamily="SimSun")
    polish(ax, bottom_zero=True)
    if ymax is not None:
        ax.set_ylim(0, ymax)
    else:
        top = max(m + s for m, s in zip(means, sds))
        ax.set_ylim(0, top * 1.16 if top > 0 else 1)
    for i, (m, s) in enumerate(zip(means, sds)):
        if not annotate or (label_indices is not None and i not in label_indices):
            continue
        txt = f"{m:.0f}" if integer_labels else f"{m:.1f}"
        ax.text(i, m + s + (ax.get_ylim()[1] - ax.get_ylim()[0]) * 0.025, txt,
                ha="center", va="bottom", fontsize=8.5 if plt.rcParams["font.size"] == 9 else 12,
                fontfamily="Times New Roman")
    return means, sds


def fig_f1(rows, out_paper, out_ppt):
    name = "fig_f1_s2_main_paired"
    groups = ["G1_FF", "G2_BF", "G6_SITE_ONLY", "A1_NO_PROFILE", "A5_NO_COMPACT", "G4_OURS"]
    labels = ["G1", "G2", "G6", "A1", "A5", "G4"]
    colors = [C["G1"], C["G2"], C["G6"], C["A1"], C["A5"], C["G4"]]
    cache = {g: pick(rows, g, "S2") for g in groups}
    for ppt in (False, True):
        configure(ppt)
        fig, axes = plt.subplots(1, 2, figsize=(10, 5.6) if ppt else (15 * CM, 6.8 * CM))
        add_ppt_title(fig, "S2 碎片与释放吞吐配对比较", ppt)
        f1_means, _ = bar_panel(axes[0], cache, groups, labels, colors, "meanStrandedBytes", "平均滞留字节 (B)",
                                label_indices={3, 4, 5})
        # A5 与 G4 两列相邻且柱高相差仅约 1 万 B，若同在柱顶外标，两个七位小数会水平相撞。
        # 保留 A5 的柱顶标注，把 G4 的数值上移到两层标签之间的空白处；偏移量按坐标轴实际
        # 量程计算而非手写实验均值，既不依赖硬编码数值也不遮住 A5 的标注。
        g4_label = axes[0].texts[-1]
        y_span = axes[0].get_ylim()[1] - axes[0].get_ylim()[0]
        g4_label.set_position((5, f1_means[-1] + y_span * 0.15))
        bar_panel(axes[1], cache, groups, labels, colors, "blocksFreedCount", "正常释放块数 (块)", integer_labels=True)
        axes[0].text(0.5, -0.20, "(a)", transform=axes[0].transAxes, ha="center", va="top")
        axes[1].text(0.5, -0.20, "(b)", transform=axes[1].transAxes, ha="center", va="top")
        fig.subplots_adjust(left=0.13 if not ppt else 0.09, right=0.98, bottom=0.25 if not ppt else 0.13,
                            top=0.86 if ppt else 0.97, wspace=0.28)
        save(fig, name, out_paper, out_ppt, ppt)


def fig_f2(rows, out_paper, out_ppt):
    name = "fig_f2_s2_paired_scatter"
    g1 = pick(rows, "G1_FF", "S2")
    g2 = pick(rows, "G2_BF", "S2")
    g4 = pick(rows, "G4_OURS", "S2")
    a5 = pick(rows, "A5_NO_COMPACT", "S2")
    panels = [(g1, g4, "G1", "G4", C["G4"]), (g2, g4, "G2", "G4", C["G4"]), (g1, a5, "G1", "A5", "#0072B2")]
    stats_out = []
    for ppt in (False, True):
        configure(ppt)
        fig, axes = plt.subplots(1, 3, figsize=(10, 5.2) if ppt else (15 * CM, 5.8 * CM))
        add_ppt_title(fig, "S2 逐种子配对散点比较", ppt)
        for idx, (ax, (xr, yr, xl, yl, color)) in enumerate(zip(axes, panels)):
            assert [r["seed"] for r in xr] == [r["seed"] for r in yr]
            x = vals(xr, "meanStrandedBytes")
            y = vals(yr, "meanStrandedBytes")
            lo = min(x + y) * 0.985
            hi = max(x + y) * 1.015
            ax.plot([lo, hi], [lo, hi], color="#999999", linestyle="--", linewidth=1.0)
            ax.scatter(x, y, s=20 if not ppt else 34, color=color, alpha=0.85,
                       edgecolors="black", linewidths=0.3, zorder=3)
            ax.set_xlim(lo, hi)
            ax.set_ylim(lo, hi)
            ax.set_box_aspect(1)
            ax.set_xlabel(f"{xl} 平均滞留字节 (B)", fontfamily="SimSun")
            ax.set_ylabel(f"{yl} 平均滞留字节 (B)", fontfamily="SimSun")
            count = sum(yy < xx for xx, yy in zip(x, y))
            if not ppt:
                stats_out.append((xl, yl, count))
            # 配对胜率放在坐标框上方，避免占住对角线附近的空白区域；
            # 三个面板各自预留上方标题带，数字不会碰到框线或参考线。
            ax.set_title(f"{count}/20 位于对角线下", loc="center", fontsize=9 if not ppt else 12,
                         fontfamily="SimSun", pad=4)
            ax.text(0.5, -0.33, f"({'abc'[idx]}) {yl} 对 {xl} 逐种子配对", transform=ax.transAxes,
                    ha="center", va="top", fontsize=9 if not ppt else 12, fontfamily="SimSun")
            polish(ax)
        # 纵轴标题是竖排长短语，面板间必须比普通柱图留出更宽走廊；
        # 报告版 wspace=0.62 给纵轴标题与相邻刻度各留出独立空间。
        fig.subplots_adjust(left=0.12 if not ppt else 0.095, right=0.97, bottom=0.34 if not ppt else 0.19,
                            top=0.88 if ppt else 0.90, wspace=0.44 if ppt else 0.58)
        save(fig, name, out_paper, out_ppt, ppt)
    return stats_out


def fig_f3(rows, out_paper, out_ppt):
    name = "fig_f3_s5_capacity_triplet"
    groups = ["G3_FQ", "G4_OURS"]
    labels = ["G3", "G4"]
    colors = [C["G3"], C["G4"]]
    cache = {g: pick(rows, g, "S5") for g in groups}
    for ppt in (False, True):
        configure(ppt)
        fig, axes = plt.subplots(1, 3, figsize=(10, 5.2) if ppt else (15 * CM, 6.9 * CM))
        add_ppt_title(fig, "S5 容量指标：G3 固定配额与 G4 零预留共享", ppt)
        admission_means, _ = bar_panel(axes[0], cache, groups, labels, colors, "admissionRatePermille", "申请准入率 (‰)", ymax=1080)
        axes[0].set_yticks([0, 250, 500, 750, 1000])
        # y 轴上限按任务书固定为 1080‰ 时，1000‰ 柱顶外标会越过画布上缘。
        # 将 G4 的 1000.0 放进朱橙柱内，既不改变上限，也避免裁切。
        axes[0].texts[-1].set_position((1, admission_means[-1] - 58))
        axes[0].texts[-1].set_color("white")
        axes[0].texts[-1].set_va("top")
        bar_panel(axes[1], cache, groups, labels, colors, "blocksFreedCount", "正常释放块数 (块)")
        bar_panel(axes[2], cache, groups, labels, colors, "oomRejectCount", "OOM 拒绝次数 (次)")
        for i, ax in enumerate(axes):
            ax.text(0.5, -0.20, f"({'abc'[i]})", transform=ax.transAxes, ha="center", va="top")
        # 第一根 G4 柱达到 1000‰，柱顶数字略超出 1080 的坐标上限；
        # 报告版在顶部留 12% 安全边距，确保数字完整而不改动规定上限。
        fig.subplots_adjust(left=0.12 if not ppt else 0.08, right=0.98, bottom=0.25 if not ppt else 0.13,
                            top=0.86 if ppt else 0.88, wspace=0.42)
        save(fig, name, out_paper, out_ppt, ppt)


def fig_f5(rows, out_paper, out_ppt):
    name = "fig_f5_k_sensitivity"
    ks = [2, 3, 5]
    groups = {2: ("G4_K2", "K2"), 3: ("G4_OURS", ""), 5: ("G4_K5", "K5")}
    scenarios = ["S1", "S2", "S5"]
    styles = [("-", "o", "#0072B2"), ("--", "s", "#D55E00"), ("-.", "^", "#009E73")]
    cache = {(s, k): pick(rows, groups[k][0], s, groups[k][1]) for s in scenarios for k in ks}
    for ppt in (False, True):
        configure(ppt)
        fig, axes = plt.subplots(1, 2, figsize=(10, 5.3) if ppt else (15 * CM, 6.5 * CM))
        add_ppt_title(fig, "寿命区数量 K 的场景敏感性", ppt)
        legend_handles = []
        for metric_idx, (metric, ylabel) in enumerate([
            ("meanStrandedBytes", "平均滞留字节 (B)"),
            ("strandedByteTicksPerFreedBlock", "单位释放块滞留代价 (B·tick/块)"),
        ]):
            ax = axes[metric_idx]
            for s, (ls, marker, color) in zip(scenarios, styles):
                y, e = zip(*(mean_sd(cache[(s, k)], metric) for k in ks))
                handle = ax.errorbar(ks, y, yerr=e, linestyle=ls, marker=marker, color=color,
                                     capsize=2.5, elinewidth=0.8, linewidth=1.4, label=s)
                if metric_idx == 0:
                    legend_handles.append(handle)
            ax.set_xticks(ks, ["2", "3", "5"])
            ax.set_xlabel("寿命区数量 K", fontfamily="SimSun")
            ax.set_ylabel(ylabel, fontfamily="SimSun")
            # 该图横轴标题较长，子图编号再下移一层，避免与 “寿命区数量 K” 叠字。
            ax.text(0.5, -0.32, f"({'ab'[metric_idx]})", transform=ax.transAxes, ha="center", va="top")
            polish(ax)
        # 三条场景曲线分布在图内的上下两层，框内 “best” 会压在 Y 值较高或较低的曲线上。
        # 改用两个面板共用的框外图例，既保持三条线的线型/点型标识，又不遮挡数据。
        fig.legend(legend_handles, ["S1", "S2", "S5"], ncol=3, loc="upper center",
                   bbox_to_anchor=(0.55, 0.985), prop={"family": "Times New Roman", "size": 9 if not ppt else 12})
        fig.subplots_adjust(left=0.14 if not ppt else 0.1, right=0.98, bottom=0.30 if not ppt else 0.13,
                            top=0.86 if ppt else 0.86, wspace=0.38)
        save(fig, name, out_paper, out_ppt, ppt)


def fig_f6(rows, out_paper, out_ppt):
    name = "fig_f6_holdout_honest"
    groups = ["G1_FF", "G2_BF", "G3_FQ", "G4_OURS", "G6_SITE_ONLY"]
    labels = ["G1", "G2", "G3", "G4", "G6"]
    colors = [C["G1"], C["G2"], C["G3"], C["G4"], C["G6"]]
    cache = {(s, g): pick(rows, g, s) for s in ("H-S1", "H-S2") for g in groups}
    # H-S1 G3 is below 1000‰ admission, so both rows use admission as paired capacity metric.
    g3_hs1_adm = mean_sd(cache[("H-S1", "G3_FQ")], "admissionRatePermille")[0]
    paired_metric = "admissionRatePermille" if g3_hs1_adm < 999 else "blocksFreedCount"
    paired_label = "申请准入率 (‰)" if paired_metric == "admissionRatePermille" else "正常释放块数 (块)"
    for ppt in (False, True):
        configure(ppt)
        fig, axes = plt.subplots(2, 2, figsize=(10, 6.5) if ppt else (15 * CM, 11 * CM))
        add_ppt_title(fig, "留出验证集诚实报告：含 G4 未占优结果", ppt)
        for row_idx, scenario in enumerate(("H-S1", "H-S2")):
            bar_panel(axes[row_idx, 0], {g: cache[(scenario, g)] for g in groups}, groups, labels, colors,
                      "meanStrandedBytes", "平均滞留字节 (B)", annotate=False)
            bar_panel(axes[row_idx, 1], {g: cache[(scenario, g)] for g in groups}, groups, labels, colors,
                      paired_metric, paired_label, integer_labels=paired_metric == "blocksFreedCount", annotate=False)
            left_letter = "ac"[row_idx]
            right_letter = "bd"[row_idx]
            axes[row_idx, 0].set_title(f"({left_letter}) {scenario} 平均滞留", fontsize=9 if not ppt else 15, fontfamily="SimSun", pad=5)
            axes[row_idx, 1].set_title(f"({right_letter}) {scenario} {paired_label.split(' (')[0]}", fontsize=9 if not ppt else 15, fontfamily="SimSun", pad=5)
        fig.subplots_adjust(left=0.12 if not ppt else 0.085, right=0.98, bottom=0.10 if not ppt else 0.08,
                            top=0.86 if ppt else 0.92, hspace=0.42, wspace=0.24)
        save(fig, name, out_paper, out_ppt, ppt)
    return paired_metric, g3_hs1_adm


def fig_f7(rows, out_paper, out_ppt):
    name = "fig_f7_compaction_turnover"
    groups = ["G1_FF", "G2_BF", "A1_NO_PROFILE", "A5_NO_COMPACT", "G4_OURS"]
    labels = ["G1", "G2", "A1", "A5", "G4"]
    colors = [C["G1"], C["G2"], C["ABL"], "#CC79A7", C["G4"]]
    cache = {g: pick(rows, g, "S2") for g in groups}
    for ppt in (False, True):
        configure(ppt)
        fig, axes = plt.subplots(1, 2, figsize=(10, 5.2) if ppt else (15 * CM, 6.5 * CM))
        add_ppt_title(fig, "合并腾空开关对整片周转与释放吞吐的影响", ppt)
        bar_panel(axes[0], cache, groups, labels, colors, "slabPagesRecycled", "Slab 整片腾空周转次数 (次)", annotate=False)
        bar_panel(axes[1], cache, groups, labels, colors, "blocksFreedCount", "正常释放块数 (块)", integer_labels=True, annotate=False)
        axes[0].text(0.5, -0.20, "(a)", transform=axes[0].transAxes, ha="center", va="top")
        axes[1].text(0.5, -0.20, "(b)", transform=axes[1].transAxes, ha="center", va="top")
        fig.subplots_adjust(left=0.14 if not ppt else 0.095, right=0.98, bottom=0.25 if not ppt else 0.13,
                            top=0.86 if ppt else 0.96, wspace=0.28)
        save(fig, name, out_paper, out_ppt, ppt)


def md_table(rows, scenarios, groups, metrics):
    lines = ["| 场景 | 组别 | " + " | ".join(metrics) + " |", "| --- | --- | " + " | ".join(["---:"] * len(metrics)) + " |"]
    for s in scenarios:
        for g in groups:
            r = pick(rows, g, s)
            cells = []
            for m in metrics:
                mu, sd = mean_sd(r, m)
                cells.append(f"{mu:.1f} ± {sd:.1f}")
            lines.append(f"| {s} | {g} | " + " | ".join(cells) + " |")
    return "\n".join(lines) + "\n"


def main():
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument("--csv", type=Path, default=here.parent / "results/formal_archive/raw_runs.csv")
    parser.add_argument("--out-dir", type=Path, default=here.parent / "results")
    args = parser.parse_args()
    rows = load_rows(args.csv)
    paper = args.out_dir / "paper_figures"
    ppt = args.out_dir / "ppt_figures"
    tables = args.out_dir / "tables"
    tables.mkdir(parents=True, exist_ok=True)
    fig_f1(rows, paper, ppt)
    pair_stats = fig_f2(rows, paper, ppt)
    fig_f3(rows, paper, ppt)
    fig_f5(rows, paper, ppt)
    paired_metric, g3_adm = fig_f6(rows, paper, ppt)
    fig_f7(rows, paper, ppt)
    holdout_metrics = ["meanStrandedBytes", "strandedByteTicksPerFreedBlock", "admissionRatePermille", "blocksFreedCount", "oomRejectCount"]
    (tables / "holdout_summary.md").write_text(
        md_table(rows, ["H-S1", "H-S2"], ["G1_FF", "G2_BF", "G3_FQ", "G4_OURS", "G6_SITE_ONLY"], holdout_metrics), encoding="utf-8")
    cost_metrics = ["slabPagesRecycled", "movedSlots", "compactCpuTicksSpent", "meanStrandedBytes", "blocksFreedCount"]
    (tables / "compaction_cost_summary.md").write_text(
        md_table(rows, ["S2", "S4"], ["G4_OURS", "A5_NO_COMPACT"], cost_metrics), encoding="utf-8")
    print("pair_stats", pair_stats)
    print("H-S1 paired_metric", paired_metric, "G3_admission", f"{g3_adm:.3f}")
    print("paper", paper)
    print("ppt", ppt)


if __name__ == "__main__":
    main()
