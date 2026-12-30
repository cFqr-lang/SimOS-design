#!/usr/bin/env python3
"""Generate the report-ready SimOS memory-management logical ER diagram."""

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
    "address": ("#D7ECF7", "#2F708F"),
    "memory": ("#D6E7F5", "#3B6F9A"),
    "policy": ("#D9EDE3", "#39745B"),
}

ENTITIES = {
    "PCB": {
        "group": "exec",
        "fields": [
            ("pid", "int", "PK"), ("programName", "str", ""),
            ("state", "enum", ""), ("role", "enum", ""),
        ],
    },
    "PROCESS_TABLE": {
        "group": "address",
        "fields": [
            ("pid", "int", "PK"), ("deferredMappingCount", "int", ""),
            ("isZombie", "bool", ""), ("isDestroyed", "bool", ""),
        ],
    },
    "PAGE_POOL": {
        "group": "memory",
        "fields": [
            ("totalFrames", "int", ""), ("poolMode", "enum", ""),
            ("freeFrames.size", "int", ""), ("globalOwnedCount", "int", ""),
            ("pageRecycleCount", "int", ""),
        ],
    },
    "BLOCK_RECORD": {
        "group": "address",
        "fields": [
            ("blockId", "int", "PK"), ("sizeBytes", "int", ""),
            ("vaddr", "number", ""), ("vpnBase", "number", ""),
            ("mappingScope", "enum", ""),
        ],
    },
    "PTE": {
        "group": "address",
        "fields": [
            ("vpn", "int", "PK"), ("pfn", "int", "FK"),
            ("refCount", "int", ""), ("zoneTag", "str", ""),
        ],
    },
    "PHYSICAL_FRAME": {
        "group": "memory",
        "fields": [
            ("pfn", "int", "PK"), ("owner*", "int", ""),
            ("fillPermille*", "int", ""), ("flagBits*", "int", ""),
        ],
    },
    "ZONE_RUNTIME": {
        "group": "policy",
        "fields": [
            ("cfg.id", "str", "PK"), ("cfg.classBucket", "enum", ""),
            ("ownedPfns.size", "int", ""), ("privateFreePfns.size", "int", ""),
        ],
    },
    "SLAB_PAGE_INFO": {
        "group": "memory",
        "fields": [
            ("pfn", "int", "PK"), ("slotSize", "int", ""),
            ("liveSlots", "int", ""), ("pageLifeClass", "LifeClass", ""),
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


def draw_entity(name: str, x: float, bottom: float, width: float = 400) -> None:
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


# All boxes are separated by > 200 logical units vertically to leave routing corridors.
draw_entity("PCB", 40, 1560)
draw_entity("PROCESS_TABLE", 550, 1560)
draw_entity("PAGE_POOL", 1060, 1560)
draw_entity("BLOCK_RECORD", 40, 1080)
draw_entity("PTE", 550, 1080)
draw_entity("PHYSICAL_FRAME", 1060, 1080)
draw_entity("ZONE_RUNTIME", 40, 520)
draw_entity("SLAB_PAGE_INFO", 1060, 520)


def cjk(text: str) -> bool:
    return any(ord(ch) > 127 for ch in text)


def relationship(
    points: list[tuple[float, float]],
    marks: list[tuple],
    dashed: bool = False,
) -> None:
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


# PCB -> private page-table handle.
y_ph = MIDY("PCB")
relationship(
    [(R("PCB"), y_ph), (L("PROCESS_TABLE"), y_ph)],
    [((R("PCB") + L("PROCESS_TABLE")) / 2, y_ph + 22, "1 : 1")],
)

# Process table -> PTE.
x_pt = MIDX("PROCESS_TABLE")
relationship(
    [(x_pt, B("PROCESS_TABLE")), (x_pt, T("PTE"))],
    [(x_pt + 24, B("PROCESS_TABLE") - 28, "1"), (x_pt + 24, T("PTE") + 28, "N")],
)

# Standard MMU: one PTE points to exactly one pfn; many PTEs can share a frame.
y_mmu = MIDY("PTE")
relationship(
    [(R("PTE"), y_mmu), (L("PHYSICAL_FRAME"), y_mmu)],
    [
        ((R("PTE") + L("PHYSICAL_FRAME")) / 2, y_mmu + 22, "N : 1"),
        ((R("PTE") + L("PHYSICAL_FRAME")) / 2, y_mmu + 58, "pfn"),
    ],
)

# Page pool allocates physical frames.
x_pp = MIDX("PAGE_POOL")
relationship(
    [(x_pp, B("PAGE_POOL")), (x_pp, T("PHYSICAL_FRAME"))],
    [(x_pp + 24, B("PAGE_POOL") - 28, "1"), (x_pp + 24, T("PHYSICAL_FRAME") + 28, "N")],
)

# Block -> PTE: one block maps to one or more PTEs by vpnCount; a PTE maps to zero or one block.
y_vpn = MIDY("PTE")
relationship(
    [(R("BLOCK_RECORD"), y_vpn), (L("PTE"), y_vpn)],
    [
        ((R("BLOCK_RECORD") + L("PTE")) / 2, y_vpn + 22, "1 : 0..N"),
        ((R("BLOCK_RECORD") + L("PTE")) / 2, max(T("BLOCK_RECORD"), T("PTE")) + 45, "地址解析"),
    ],
    dashed=True,
)

# BlockRecord.pfns[]: a frame can host many logical blocks; a block occupies one or more frames.
pfn_y = B("BLOCK_RECORD") - 80
pfn_left_x = L("BLOCK_RECORD") + 240
pfn_right_x = L("PHYSICAL_FRAME") + 160
relationship(
    [
        (pfn_left_x, B("BLOCK_RECORD")),
        (pfn_left_x, pfn_y),
        (pfn_right_x, pfn_y),
        (pfn_right_x, B("PHYSICAL_FRAME")),
    ],
    [
        (pfn_left_x - 42, B("BLOCK_RECORD") - 38, "1..N"),
        (pfn_right_x - 45, B("PHYSICAL_FRAME") - 38, "N"),
        ((pfn_left_x + pfn_right_x) / 2, pfn_y - 28, "pfns[]"),
    ],
    dashed=True,
)

# Physical frame may be formatted as one Slab page.
x_slab = MIDX("PHYSICAL_FRAME")
relationship(
    [(x_slab, B("PHYSICAL_FRAME")), (x_slab, T("SLAB_PAGE_INFO"))],
    [
        (x_slab + 36, B("PHYSICAL_FRAME") - 38, "0..1"),
        (x_slab + 36, T("SLAB_PAGE_INFO") + 38, "1"),
        (x_slab + 95, (B("PHYSICAL_FRAME") + T("SLAB_PAGE_INFO")) / 2, "格式化"),
    ],
)

# Direct horizontal partition-ownership relation; no bottom U-shaped detour.
y_zone = MIDY("ZONE_RUNTIME")
relationship(
    [(R("ZONE_RUNTIME"), y_zone), (L("SLAB_PAGE_INFO"), y_zone)],
    [
        (R("ZONE_RUNTIME") + 30, y_zone + 22, "1"),
        (L("SLAB_PAGE_INFO") - 30, y_zone + 22, "N"),
        ((R("ZONE_RUNTIME") + L("SLAB_PAGE_INFO")) / 2, y_zone + 54, "分区归属"),
    ],
    dashed=True,
)

# Slab slot reference uses the reviewer-verified zero-crossing path.
slot_channel_y = B("BLOCK_RECORD") - 220
slot_block_x = L("BLOCK_RECORD") + 60
slot_slab_x = L("SLAB_PAGE_INFO") + 50
relationship(
    [
        (slot_slab_x, T("SLAB_PAGE_INFO")),
        (slot_slab_x, slot_channel_y),
        (slot_block_x, slot_channel_y),
        (slot_block_x, B("BLOCK_RECORD")),
    ],
    [
        (slot_slab_x + 28, T("SLAB_PAGE_INFO") + 28, "1"),
        (slot_block_x - 30, B("BLOCK_RECORD") - 30, "N"),
        (slot_block_x + 120, slot_channel_y - 30, "slotBlocks"),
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

# Legend only; detailed qualification lives in the README figure captions.
ax.plot([42, 132], [legend_y, legend_y], color=LINE, linewidth=0.8)
ax.text(145, legend_y, "实线：对象 / 地址映射", ha="left", va="center", fontsize=9.0, fontfamily=CN_FONT, color=INK)
ax.plot([640, 640], [legend_y - 12, legend_y + 12], color=LINE, linewidth=0.8)
ax.plot([680, 770], [legend_y, legend_y], color=LINE, linewidth=0.8, linestyle=(0, (4, 3)))
ax.text(790, legend_y, "虚线：条件 / 逻辑关联", ha="left", va="center", fontsize=9.0, fontfamily=CN_FONT, color=INK)

base = OUT_DIR / "fig_memory_lifetime_er"
fig.savefig(base.with_suffix(".svg"), facecolor="white")
fig.savefig(base.with_suffix(".pdf"), facecolor="white")
fig.savefig(base.with_suffix(".png"), dpi=600, facecolor="white")
plt.close(fig)

for suffix in (".svg", ".pdf", ".png"):
    print(base.with_suffix(suffix))
