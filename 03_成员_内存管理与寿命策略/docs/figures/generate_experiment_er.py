#!/usr/bin/env python3
"""Generate the report-ready scenario/experiment logical ER diagram."""

from __future__ import annotations

from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Rectangle


OUT_DIR = Path(__file__).resolve().parent / "paper"
OUT_DIR.mkdir(parents=True, exist_ok=True)

CM = 1 / 2.54
FIG_W_CM = 15.0
FIG_H_CM = 15.0  # Replaced after layout; kept only as a safe initial value.
VIEW_W = 1500
VIEW_H = 2100
EN_FONT = "Times New Roman"
CN_FONT = "SimSun"

plt.rcParams.update({
    "font.family": EN_FONT,
    "mathtext.fontset": "stix",
    "axes.unicode_minus": False,
    "font.size": 9.0,
    "pdf.fonttype": 42,
    "ps.fonttype": 42,
})

INK = "#222222"
LINE = "#3A3A3A"
PALETTE = {
    "plan": ("#F8DFC2", "#9A6330"),
    "input": ("#D7ECF7", "#2F708F"),
    "run": ("#ECECEC", "#666666"),
    "output": ("#D9EDE3", "#39745B"),
}

ENTITIES = {
    "ScenarioPlan": {
        "group": "plan",
        "fields": [
            ("scenarioId", "str", "PK"), ("processes", "", ""),
            ("initialThreads", "", ""), ("spawnPlan", "", ""),
            ("worldChannels", "", ""), ("batchArrivalPlan", "", ""),
            ("diskModifiers", "", ""),
        ],
    },
    "InitialThreadSpec": {
        "group": "input",
        "fields": [
            ("kind", "enum", ""), ("scriptFunc", "str", ""),
            ("count", "int", ""), ("pid", "int", "FK"),
        ],
    },
    "SpawnPlanItem": {
        "group": "input",
        "fields": [
            ("arrivalSeq", "int", "PK"), ("emitTick", "int", ""),
            ("pid", "int", "FK"), ("kind", "enum", ""),
            ("scriptFunc", "str", ""),
        ],
    },
    "PlannedBatch": {
        "group": "input",
        "fields": [
            ("emitTick", "int", ""), ("pid", "int", "FK"),
            ("channelTag", "str", ""), ("allocSiteId", "str", ""),
            ("items", "", ""),
        ],
    },
    "DiskPhaseModifier": {
        "group": "input",
        "fields": [
            ("fromTick", "int", ""), ("toTick", "int", ""),
            ("latencyMultiplierPermille", "", ""),
            ("pinUserBufPermille", "", ""),
        ],
    },
    "ExperimentJob": {
        "group": "run",
        "fields": [
            ("groupId", "str", "PK"), ("scenarioId", "str", "PK"),
            ("seed", "int", "PK"), ("variantTag", "str", "PK"),
            ("kConfig", "int", ""),
        ],
    },
    "BatchResult": {
        "group": "run",
        "fields": [
            ("fingerprint", "str", "PK"), ("run_fingerprint", "str", ""),
            ("seed", "int", ""), ("ticks", "int", ""),
            ("invariantErrors", "string[]", ""),
        ],
    },
    "MetricsSnapshot": {
        "group": "output",
        "fields": [
            ("durationTicks", "int", ""), ("admissionRatePermille", "", ""),
            ("meanStrandedBytes", "", ""), ("strandedWastePermille", "", ""),
            ("oomRejectCount", "int", ""),
        ],
    },
    "ExperimentRow": {
        "group": "output",
        "fields": [
            ("groupId", "str", "PK"), ("scenarioId", "str", "PK"),
            ("seed", "int", "PK"), ("variantTag", "str", "PK"),
            ("run_fingerprint", "str", "FK"),
        ],
    },
    "PhaseTracePoint": {
        "group": "output",
        "fields": [
            ("tick", "int", ""), ("lifeClass", "str", ""),
            ("behaviorTag", "str", ""),
        ],
    },
}

HEADER_H = 48
ROW_H = 40
PAD_BOTTOM = 14


def entity_height(name: str) -> int:
    return HEADER_H + ROW_H * len(ENTITIES[name]["fields"]) + PAD_BOTTOM


fig = plt.figure(figsize=(FIG_W_CM * CM, FIG_H_CM * CM), dpi=600, facecolor="white")
ax = fig.add_axes([0, 0, 1, 1])
ax.set_xlim(0, VIEW_W)
ax.set_ylim(-80, VIEW_H)
ax.set_aspect("equal")
ax.axis("off")

POS: dict[str, tuple[float, float, float, float]] = {}


def draw_entity(name: str, x: float, bottom: float, width: float = 430) -> None:
    spec = ENTITIES[name]
    h = entity_height(name)
    top = bottom + h
    POS[name] = (x, bottom, x + width, top)
    fill, border = PALETTE[spec["group"]]
    ax.add_patch(Rectangle((x, bottom), width, h, facecolor="white", edgecolor=border, linewidth=0.9, zorder=2))
    ax.add_patch(Rectangle((x, top - HEADER_H), width, HEADER_H, facecolor=fill, edgecolor=border, linewidth=0.9, zorder=3))
    ax.text(
        x + width / 2, top - HEADER_H / 2, name,
        ha="center", va="center", fontsize=9.0, fontweight="bold",
        fontfamily=EN_FONT, color=INK, zorder=4,
    )
    first_y = top - HEADER_H - 20
    for i, (field_name, field_type, key) in enumerate(spec["fields"]):
        y = first_y - i * ROW_H
        suffix = f"  [{key}]" if key else ""
        text = f"{field_name} : {field_type}{suffix}" if field_type else f"{field_name}{suffix}"
        ax.text(
            x + 12, y, text, ha="left", va="center", fontsize=9.0,
            fontweight="bold" if key == "PK" else "normal",
            fontfamily=EN_FONT, color=INK, zorder=4,
        )


def L(name: str) -> float:
    return POS[name][0]


def B(name: str) -> float:
    return POS[name][1]


def R(name: str) -> float:
    return POS[name][2]


def T(name: str) -> float:
    return POS[name][3]


def MIDY(name: str) -> float:
    return (B(name) + T(name)) / 2


def MIDX(name: str) -> float:
    return (L(name) + R(name)) / 2


# Three columns with >= 100-unit corridors between vertically adjacent boxes.
draw_entity("ScenarioPlan", 20, 1600)
draw_entity("InitialThreadSpec", 20, 1260)
draw_entity("SpawnPlanItem", 20, 895)
draw_entity("PlannedBatch", 20, 530)
draw_entity("DiskPhaseModifier", 20, 205)

draw_entity("ExperimentJob", 535, 1640)
draw_entity("BatchResult", 535, 1240)
draw_entity("MetricsSnapshot", 535, 850)

draw_entity("ExperimentRow", 1050, 1630)
draw_entity("PhaseTracePoint", 1050, 1320)


def cjk(text: str) -> bool:
    return any(ord(ch) > 127 for ch in text)


def relationship(points: list[tuple[float, float]], marks: list[tuple], dashed: bool = False) -> None:
    xs, ys = zip(*points)
    ax.plot(
        xs, ys, color=LINE, linewidth=0.8,
        linestyle=(0, (4, 3)) if dashed else "solid",
        solid_capstyle="butt", zorder=1,
    )
    for mark in marks:
        x, y, text = mark[:3]
        rotation = mark[3] if len(mark) > 3 else 0
        ax.text(
            x, y, text, ha="center", va="center", fontsize=9.0,
            fontfamily=CN_FONT if cjk(text) else EN_FONT, color=INK,
            rotation=rotation,
            bbox={"facecolor": "white", "edgecolor": "none", "pad": 0.6},
            zorder=5,
        )


# ScenarioPlan -> ExperimentJob at y=1650, separated from the child bus below.
y_job = 1650
relationship(
    [(R("ScenarioPlan"), y_job), (L("ExperimentJob"), y_job)],
    [
        ((R("ScenarioPlan") + L("ExperimentJob")) / 2, y_job + 22, "1 : N"),
        ((R("ScenarioPlan") + L("ExperimentJob")) / 2, y_job + 55, "逐局"),
    ],
)

# Child bus starts from ScenarioPlan's lower-right segment and stays below the job line.
bus_x = (R("ScenarioPlan") + L("ExperimentJob")) / 2
bus_top_y = B("ScenarioPlan") - 70
relationship([(R("ScenarioPlan"), bus_top_y), (bus_x, bus_top_y)], [])
for child in ("InitialThreadSpec", "SpawnPlanItem", "PlannedBatch", "DiskPhaseModifier"):
    cy = MIDY(child)
    relationship([(bus_x, bus_top_y), (bus_x, cy), (R(child), cy)], [])
ax.text(bus_x + 34, 1160, "计划子项", ha="center", va="center", fontsize=9.0,
        fontfamily=CN_FONT, color=INK, rotation=90,
        bbox={"facecolor": "white", "edgecolor": "none", "pad": 0.6})

# Job -> result -> embedded metrics.
x_run = MIDX("ExperimentJob")
relationship(
    [(x_run, B("ExperimentJob")), (x_run, T("BatchResult"))],
    [(x_run - 28, B("ExperimentJob") - 28, "1"), (x_run - 28, T("BatchResult") + 28, "1")],
)
relationship(
    [(x_run, B("BatchResult")), (x_run, T("MetricsSnapshot"))],
    [(x_run - 28, B("BatchResult") - 28, "1"), (x_run - 28, T("MetricsSnapshot") + 28, "1"),
     (x_run + 75, (B("BatchResult") + T("MetricsSnapshot")) / 2, "metrics")],
)

# BatchResult -> CSV row through an upper-right channel.
row_channel_x = 1015
y_csv_start = B("ExperimentJob") - 200
y_row = MIDY("ExperimentRow")
relationship(
    [(R("BatchResult"), y_csv_start), (row_channel_x, y_csv_start),
     (row_channel_x, y_row), (L("ExperimentRow"), y_row)],
    [
        (R("BatchResult") + 24, y_csv_start + 22, "1"),
        (L("ExperimentRow") - 24, y_row + 22, "1"),
        (row_channel_x + 34, 1565, "CSV 行", 90),
    ],
    dashed=True,
)

# BatchResult -> optional phaseTrace element, straight through a dedicated corridor.
y_trace = MIDY("PhaseTracePoint")
relationship(
    [(R("BatchResult"), y_trace), (L("PhaseTracePoint"), y_trace)],
    [
        ((R("BatchResult") + L("PhaseTracePoint")) / 2 - 32, max(T("BatchResult"), T("PhaseTracePoint")) + 24, "1 : 0..N"),
        (1130, max(T("BatchResult"), T("PhaseTracePoint")) + 64, "phaseTrace"),
    ],
    dashed=True,
)

# Crop excess whitespace while keeping 100 logical units = 1 cm.
legend_y = min(B(name) for name in POS) - 60
y_min = legend_y - 50
y_max = max(T(name) for name in POS) + 50
FIG_H_CM = (y_max - y_min) / 100
fig.set_size_inches(FIG_W_CM * CM, FIG_H_CM * CM)
ax.set_ylim(y_min, y_max)

# Legend only; detailed qualification lives in README captions.
ax.plot([42, 132], [legend_y, legend_y], color=LINE, linewidth=0.8)
ax.text(145, legend_y, "实线：计划 / 运行 / 嵌套结果", ha="left", va="center", fontsize=9.0, fontfamily=CN_FONT, color=INK)
ax.plot([640, 640], [legend_y - 12, legend_y + 12], color=LINE, linewidth=0.8)
ax.plot([680, 770], [legend_y, legend_y], color=LINE, linewidth=0.8, linestyle=(0, (4, 3)))
ax.text(790, legend_y, "虚线：派生 / 可选视图", ha="left", va="center", fontsize=9.0, fontfamily=CN_FONT, color=INK)

base = OUT_DIR / "fig_experiment_dataflow_er"
fig.savefig(base.with_suffix(".svg"), facecolor="white")
fig.savefig(base.with_suffix(".pdf"), facecolor="white")
fig.savefig(base.with_suffix(".png"), dpi=600, facecolor="white")
plt.close(fig)

for suffix in (".svg", ".pdf", ".png"):
    print(base.with_suffix(suffix))
