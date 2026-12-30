#!/usr/bin/env python3
"""Generate the report-ready lifecycle-learning logical ER diagram."""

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
VIEW_H = 2000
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
    "exec": ("#F8DFC2", "#9A6330"),
    "policy": ("#D9EDE3", "#39745B"),
    "memory": ("#D6E7F5", "#3B6F9A"),
    "decision": ("#DDEFD5", "#4E7A3A"),
}

ENTITIES = {
    "PCB": {
        "group": "exec",
        "fields": [
            ("pid", "int", "PK"), ("programName", "str", ""),
            ("isKernelProcess", "bool", ""), ("role", "enum", ""),
        ],
    },
    "ObservedProcessProfile": {
        "group": "exec",
        "fields": [
            ("pid", "int", "PK"), ("diskIoBlockedTicks", "int", ""),
            ("netBlockedTicks", "int", ""), ("behaviorTag*", "enum", ""),
        ],
    },
    "BlockRecord": {
        "group": "memory",
        "fields": [
            ("blockId", "int", "PK"), ("ownerPidForMapping", "int", ""),
            ("allocSiteId", "str", ""), ("channel", "enum", ""),
            ("allocTick", "int", ""),
        ],
    },
    "BlockIndexEntry": {
        "group": "policy",
        "fields": [
            ("blockId", "int", "PK"), ("contextKey", "str", "FK"),
            ("allocTick", "int", ""),
        ],
    },
    "ContextStat": {
        "group": "policy",
        "fields": [
            ("contextKey", "str", "PK"), ("allocSiteId", "str", ""),
            ("isShared", "bool", ""), ("windowSamples", "int", ""),
            ("fastCount", "int", ""),
        ],
    },
    "AllocDecision": {
        "group": "decision",
        "fields": [
            ("targetZoneId", "str", "FK"), ("lifeClassUsed", "enum", ""),
            ("reasonCode", "enum", ""), ("requestPageMerge", "bool", ""),
        ],
    },
    "AllocOutcome": {
        "group": "decision",
        "fields": [
            ("ok", "bool", ""), ("blockId", "int", "FK"),
            ("zoneId", "str", "FK"), ("decision", "AllocDecision", ""),
        ],
    },
    "ZoneConfig": {
        "group": "policy",
        "fields": [
            ("id", "str", "PK"), ("classBucket", "enum", ""),
            ("neutralScorePermille", "int", ""),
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


def draw_entity(name: str, x: float, bottom: float, width: float = 410) -> None:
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
        ax.text(
            x + 12, y, f"{field_name} : {field_type}{suffix}",
            ha="left", va="center", fontsize=9.0,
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


# Top row, middle observation row, and result row all keep > 100-unit corridors.
draw_entity("PCB", 30, 1280)
draw_entity("ObservedProcessProfile", 545, 1280)
draw_entity("AllocDecision", 1060, 1280)
draw_entity("ZoneConfig", 1060, 1630)

draw_entity("BlockRecord", 30, 900)
draw_entity("BlockIndexEntry", 545, 940)
draw_entity("ContextStat", 1060, 820)
draw_entity("AllocOutcome", 545, 400)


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


# PCB -> observed profile.
y_top = MIDY("PCB")
relationship(
    [(R("PCB"), y_top), (L("ObservedProcessProfile"), y_top)],
    [((R("PCB") + L("ObservedProcessProfile")) / 2, y_top + 22, "1 : 1")],
)

# Behavior tag is only a prior input to AllocDecision; never to ContextStat aggregation.
relationship(
    [(R("ObservedProcessProfile"), y_top), (L("AllocDecision"), y_top)],
    [
        ((R("ObservedProcessProfile") + L("AllocDecision")) / 2, y_top + 22, "0..1 : N"),
        ((R("ObservedProcessProfile") + L("AllocDecision")) / 2, max(T("ObservedProcessProfile"), T("AllocDecision")) + 45, "先验输入"),
    ],
    dashed=True,
)

# ZoneConfig directly above AllocDecision; short vertical targetZoneId relation.
zone_x = L("ZoneConfig") + 80
relationship(
    [(zone_x, B("ZoneConfig")), (zone_x, T("AllocDecision"))],
    [
        (zone_x - 28, B("ZoneConfig") - 28, "1"),
        (zone_x - 28, T("AllocDecision") + 28, "N"),
        (zone_x + 88, (B("ZoneConfig") + T("AllocDecision")) / 2, "targetZoneId"),
    ],
)

# Context posterior feeds AllocDecision through a separate right-side vertical corridor.
posterior_x = R("AllocDecision") - 80
relationship(
    [(posterior_x, T("ContextStat")), (posterior_x, B("AllocDecision"))],
    [
        (posterior_x + 28, T("ContextStat") + 28, "1"),
        (posterior_x + 28, B("AllocDecision") - 28, "N"),
        (posterior_x - 90, (T("ContextStat") + B("AllocDecision")) / 2, "后验估计"),
    ],
    dashed=True,
)

# BlockRecord -> blockIndex entry: clean direct horizontal; both 0..1 on one line above the segment.
y_index = MIDY("BlockRecord")
relationship(
    [(R("BlockRecord"), y_index), (L("BlockIndexEntry"), y_index)],
    [
        ((R("BlockRecord") + L("BlockIndexEntry")) / 2, max(T("BlockRecord"), T("BlockIndexEntry")) + 24, "0..1 : 0..1"),
        ((R("BlockRecord") + L("BlockIndexEntry")) / 2, max(T("BlockRecord"), T("BlockIndexEntry")) + 64, "活动索引"),
    ],
    dashed=True,
)

# BlockIndexEntry -> ContextStat: both cardinalities above the line near the two boxes.
y_context = 1000
relationship(
    [(R("BlockIndexEntry"), y_context), (L("ContextStat"), y_context)],
    [
        ((R("BlockIndexEntry") + L("ContextStat")) / 2, y_context + 22, "N : 1"),
        ((R("BlockIndexEntry") + L("ContextStat")) / 2, y_context + 55, "contextKey"),
    ],
)

# AllocOutcome.decision nests AllocDecision; use the interior x=1010 corridor.
y_dec = MIDY("AllocDecision") - 50
decision_corridor_x = 1010
decision_bottom_y = MIDY("AllocOutcome")
relationship(
    [
        (L("AllocDecision"), y_dec),
        (decision_corridor_x, y_dec),
        (decision_corridor_x, decision_bottom_y),
        (R("AllocOutcome"), decision_bottom_y),
    ],
    [
        (L("AllocDecision") - 28, y_dec + 22, "1"),
        (R("AllocOutcome") + 24, decision_bottom_y + 22, "1"),
        (1085, decision_bottom_y + 28, "decision"),
    ],
)

# Success result references BlockRecord from the middle of its bottom edge.
success_x = MIDX("BlockRecord")
success_channel_y = B("BlockRecord") - 80
relationship(
    [
        (L("AllocOutcome"), MIDY("AllocOutcome")),
        (500, MIDY("AllocOutcome")),
        (500, success_channel_y),
        (success_x, success_channel_y),
        (success_x, B("BlockRecord")),
    ],
    [
        (525, MIDY("AllocOutcome") + 22, "0..1"),
        (success_x + 35, B("BlockRecord") - 36, "0..1"),
        (534, 730, "成功块", 90),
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
ax.text(145, legend_y, "实线：对象 / 直接引用", ha="left", va="center", fontsize=9.0, fontfamily=CN_FONT, color=INK)
ax.plot([640, 640], [legend_y - 12, legend_y + 12], color=LINE, linewidth=0.8)
ax.plot([680, 770], [legend_y, legend_y], color=LINE, linewidth=0.8, linestyle=(0, (4, 3)))
ax.text(790, legend_y, "虚线：逻辑输入 / 条件关联", ha="left", va="center", fontsize=9.0, fontfamily=CN_FONT, color=INK)

base = OUT_DIR / "fig_lifecycle_decision_er"
fig.savefig(base.with_suffix(".svg"), facecolor="white")
fig.savefig(base.with_suffix(".pdf"), facecolor="white")
fig.savefig(base.with_suffix(".png"), dpi=600, facecolor="white")
plt.close(fig)

for suffix in (".svg", ".pdf", ".png"):
    print(base.with_suffix(suffix))
