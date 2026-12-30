#!/usr/bin/env python3
"""Draw F8 causal-chain experimental design figure and editable draw.io source.

F8 是结构示意图而非实验数据图：它不读取或重算任何实验均值，只固定展示任务书
规定的数据口径、两条因果链、三层寿命归因支路与两个机制检验维度。报告版采用
15 cm × 16 cm 的完整白底画布；PPT 版按 16:9 重新排布，二者均不依赖外部图片。
"""

from __future__ import annotations

from pathlib import Path
from xml.etree import ElementTree as ET

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyArrowPatch, Rectangle


CM = 1 / 2.54
DARK = "#222222"
CAP = "#00866A"
LIFE = "#0069A8"
FOCUS = "#C55200"
PALE_CAP = "#F1FAF7"
PALE_LIFE = "#F2F8FC"
PALE_FOCUS = "#FFF7F0"
PALE_INPUT = "#F5F6F7"


def configure() -> None:
    """统一报告与 PPT 的中英文字体；PDF 以 Type 42 嵌入字形。"""

    plt.rcParams.update({
        # F8 的节点文字是“中文短语 + 少量编号”的混排字符串；显式以宋体作为
        # 整段字形回退可避免部分 Matplotlib 构建在 Times New Roman 中逐字找 CJK
        # 时出现缺字警告。纯数字刻度/数据的西文字体规范由 F1–F7 的数据轴承担。
        "font.family": "SimSun",
        "mathtext.fontset": "stix",
        "axes.unicode_minus": False,
        "pdf.fonttype": 42,
        "ps.fonttype": 42,
        "figure.facecolor": "white",
        "savefig.facecolor": "white",
    })


def box(ax, rect, color: str, fill: str, lw: float) -> None:
    """画无圆角、无阴影的学术线框。"""

    x, y, w, h = rect
    ax.add_patch(Rectangle((x, y), w, h, facecolor=fill, edgecolor=color,
                           linewidth=lw, joinstyle="miter", zorder=2))


def txt(ax, x: float, y: float, s: str, fs: float, *, color: str = DARK,
        bold: bool = False, ha: str = "center") -> None:
    """单行居中文本；所有字号由调用处以最终物理画布上的 pt 明确给出。"""

    # SimSun 在当前 Windows 字体文件只有常规字重；标题层级改用语义色区分，
    # 不再请求不存在的伪粗体，避免 findfont 警告混入可复现输出。
    ax.text(x, y, s, ha=ha, va="center", fontsize=fs, color=color, fontfamily="SimSun", zorder=4)


def line(ax, points, color: str, lw: float) -> None:
    """画正交连接线；点列按调用处显式坐标生成，避免自动布线穿框。"""

    ax.plot([p[0] for p in points], [p[1] for p in points], color=color,
            linewidth=lw, solid_capstyle="butt", solid_joinstyle="miter", zorder=1)


def arrow(ax, p1, p2, color: str, lw: float, scale: float = 8) -> None:
    """末端实心箭头，表示公共输入或父节点到子检验的属于关系。"""

    ax.add_patch(FancyArrowPatch(
        p1, p2, arrowstyle="-|>", mutation_scale=scale, linewidth=lw,
        color=color, shrinkA=0, shrinkB=0, joinstyle="miter", zorder=3,
    ))


def draw_report(out: Path) -> None:
    """生成 15.0 cm × 16.0 cm 报告版；不加图内主标题，题注由正文排版。"""

    configure()
    width_units, height_units = 100.0, 106.6667
    fig = plt.figure(figsize=(15 * CM, 16 * CM))
    # 画布四边铺满，x=100 与 y=106.6667 等比例对应 15×16 cm。
    # 不使用 bbox_inches='tight'，确保 PDF/PNG 物理宽度严格保持 15.0 cm。
    ax = fig.add_axes([0, 0, 1, 1])
    ax.set_xlim(0, width_units)
    ax.set_ylim(0, height_units)
    ax.axis("off")
    fs, fs_h = 9.0, 9.25
    lw = 0.8

    # 顶部公共输入条：三段信息分别写清负载范围、正式规模/时长、自动降种子口径。
    common = (2, 94, 96, 9.6)
    box(ax, common, DARK, PALE_INPUT, lw)
    txt(ax, 50, 101.05, "公共输入｜固定负载 S1–S6（参数冻结） · 留出场景 H-S1 / H-S2（从不调参）", fs)
    txt(ax, 50, 98.05, "T = 20000 tick｜20 种子（2026001–2026020）/ 1540 局", fs)
    txt(ax, 50, 95.35, "§13.2 单局校准 5.111 s > 5.0 s，自动采用 20 种子；非冒烟、非 30 种子", fs)

    # 左链只承载 H2：G4/G3 的唯一变量是池模式，S5 上同时报告三项容量指标。
    cap = (2, 64, 29.5, 23)
    box(ax, cap, CAP, PALE_CAP, lw)
    txt(ax, 16.75, 84.1, "容量线｜检验 H2", fs_h, color=CAP, bold=True)
    txt(ax, 16.75, 80.2, "G4（OURS） vs G3（FQ）", fs)
    txt(ax, 16.75, 76.8, "严格单变量：", fs)
    txt(ax, 16.75, 73.4, "零预留共享公共池", fs)
    txt(ax, 16.75, 70.0, "私有固定配额片池", fs)
    txt(ax, 16.75, 66.6, "寿命推断 / 聚簇 / 腾空相同", fs)
    s5 = (5, 41, 23.5, 15.5)
    box(ax, s5, CAP, "#FFFFFF", lw)
    txt(ax, 16.75, 53.3, "主场景 S5｜偏斜洪峰", fs_h, color=CAP, bold=True)
    txt(ax, 16.75, 49.6, "配对指标", fs)
    txt(ax, 16.75, 46.1, "准入率 · OOM 拒绝", fs)
    txt(ax, 16.75, 42.7, "正常释放块数", fs)

    # 右链公共根：寿命分区、在线学习、站点聚簇和合并腾空共同构成 G4 组合干预。
    life = (34.5, 77, 63.5, 13)
    box(ax, life, LIFE, PALE_LIFE, lw)
    txt(ax, 66.25, 86.5, "寿命线｜检验 H1 / H3 / H4", fs_h, color=LIFE, bold=True)
    txt(ax, 66.25, 82.3, "G4：寿命分区 + 在线学习 + 站点聚簇 + 合并腾空", fs)

    # 支路 1：H1 基线；支路 2：五个单开关与 G6/G5* 对照；支路 3：去整理混杂。
    b1 = (34.5, 56, 63.5, 16)
    box(ax, b1, LIFE, "#FFFFFF", lw)
    txt(ax, 66.25, 68.7, "支路 1｜H1 基线对照", fs_h, color=LIFE, bold=True)
    txt(ax, 66.25, 64.4, "G4 vs G1（FF）/ G2（BF）；主场景 S2", fs)
    txt(ax, 66.25, 60.0, "碎片与准入率 / 正常释放块数配对报告；20/20 种子配对更低", fs)

    b2 = (34.5, 35, 63.5, 18)
    box(ax, b2, LIFE, "#FFFFFF", lw)
    txt(ax, 66.25, 50.1, "支路 2｜严格单开关消融", fs_h, color=LIFE, bold=True)
    txt(ax, 66.25, 45.9, "G4 vs A1–A5：逐个关闭在线画像 / 行为先验 / 锚点 LRU", fs)
    txt(ax, 66.25, 42.1, "站点聚簇 / 合并腾空；另设 G6 纯站点组合对照", fs)
    txt(ax, 66.25, 38.3, "G5* 是意图寿命档参考，不是理论上界", fs)

    b3 = (34.5, 17, 63.5, 15)
    box(ax, b3, LIFE, "#FFFFFF", lw)
    txt(ax, 66.25, 29.2, "支路 3｜去整理混杂组合归因", fs_h, color=LIFE, bold=True)
    txt(ax, 66.25, 25.0, "A5（关整理）vs G1（FF）/ G2（BF）", fs)
    txt(ax, 66.25, 21.0, "双方均不整理，检验寿命分流本身的净收益", fs)

    # 底部两个维度验证项：H4 看 K 粒度，H3② 看同站点相位反转后的再学习。
    h4 = (34.5, 2, 31, 11.5)
    h3 = (68, 2, 30, 11.5)
    box(ax, h4, FOCUS, PALE_FOCUS, lw)
    txt(ax, 50, 10.8, "H4｜粒度敏感性", fs_h, color=FOCUS, bold=True)
    txt(ax, 50, 7.1, "K = 2 / 3 / 5；S1、S2、S5", fs)
    txt(ax, 50, 3.8, "碎片与单位释放滞留代价", fs)
    box(ax, h3, FOCUS, PALE_FOCUS, lw)
    txt(ax, 83, 10.8, "H3②｜相位再学习", fs_h, color=FOCUS, bold=True)
    txt(ax, 83, 7.1, "S6：5000→FAST，12000→SLOW", fs)
    txt(ax, 83, 3.8, "比较 G4 与 A1 的翻转滞后", fs)

    # 输入到两条链的独立箭头。
    arrow(ax, (16.75, 94), (16.75, 87), CAP, lw)
    arrow(ax, (66.25, 94), (66.25, 90), LIFE, lw)
    arrow(ax, (16.75, 64), (16.75, 56.5), CAP, lw)

    # 寿命线使用左侧专用正交母线（x=33，位于容量框右侧 31.5 与寿命框左侧 34.5 之间）。
    # 母线只连到各框左边缘，节点内部不布线；底部再沿 y=15.2 的空走廊分发到 H4/H3。
    line(ax, [(66.25, 77), (66.25, 74.6), (33, 74.6), (33, 15.2)], LIFE, lw)
    for y in (64, 44, 24.5):
        arrow(ax, (33, y), (34.5, y), LIFE, lw)
    line(ax, [(33, 15.2), (83, 15.2)], FOCUS, lw)
    arrow(ax, (50, 15.2), (50, 13.5), FOCUS, lw)
    arrow(ax, (83, 15.2), (83, 13.5), FOCUS, lw)

    out.mkdir(parents=True, exist_ok=True)
    base = out / "fig_f8_design_matrix"
    fig.savefig(base.with_suffix(".pdf"))
    fig.savefig(base.with_suffix(".png"), dpi=600)
    plt.close(fig)


def draw_ppt(out: Path) -> None:
    """生成 12 in × 6.75 in（16:9）PPT 版；重新排布而非直接放大纵向报告版。"""

    configure()
    fig = plt.figure(figsize=(12, 6.75))
    ax = fig.add_axes([0.015, 0.02, 0.97, 0.90])
    ax.set_xlim(0, 160)
    ax.set_ylim(0, 90)
    ax.axis("off")
    fig.text(0.5, 0.965, "双因果链与分层单开关归因实验设计", ha="center", va="center",
             fontsize=18, color=DARK, fontfamily="SimSun")
    fs, fs_h, fs_small = 11.2, 12.0, 10.5
    lw = 1.05

    common = (2, 80, 156, 9.5)
    box(ax, common, DARK, PALE_INPUT, lw)
    txt(ax, 80, 86.9, "公共输入｜固定负载 S1–S6（参数冻结） · 留出场景 H-S1 / H-S2（从不调参）", fs_small)
    txt(ax, 80, 84.0, "T = 20000 tick｜20 种子（2026001–2026020）/ 1540 局", fs)
    txt(ax, 80, 81.5, "§13.2 单局校准 5.111 s > 5.0 s，自动采用 20 种子；非冒烟、非 30 种子", fs_small)

    cap = (2, 50, 41, 24)
    box(ax, cap, CAP, PALE_CAP, lw)
    txt(ax, 22.5, 70.5, "容量线｜检验 H2", fs_h, color=CAP, bold=True)
    txt(ax, 22.5, 66.0, "G4（OURS） vs G3（FQ）", fs)
    txt(ax, 22.5, 61.4, "严格单变量差异", fs_small)
    txt(ax, 22.5, 57.3, "零预留共享公共池 / 私有固定配额片池", fs_small)
    txt(ax, 22.5, 53.4, "寿命推断 · 聚簇 · 腾空逻辑相同", fs_small)
    s5 = (5, 28, 35, 17)
    box(ax, s5, CAP, "#FFFFFF", lw)
    txt(ax, 22.5, 41.8, "主场景 S5｜偏斜洪峰", fs_h, color=CAP, bold=True)
    txt(ax, 22.5, 37.0, "配对指标", fs)
    txt(ax, 22.5, 32.7, "准入率 · OOM 拒绝 · 释放块数", fs_small)

    life = (47, 65, 111, 12)
    box(ax, life, LIFE, PALE_LIFE, lw)
    txt(ax, 102.5, 74.1, "寿命线｜检验 H1 / H3 / H4", fs_h, color=LIFE, bold=True)
    txt(ax, 102.5, 69.7, "G4：寿命分区 + 在线学习 + 站点聚簇 + 合并腾空", fs)

    b1 = (47, 47, 111, 15)
    box(ax, b1, LIFE, "#FFFFFF", lw)
    txt(ax, 102.5, 58.8, "支路 1｜H1 基线对照", fs_h, color=LIFE, bold=True)
    txt(ax, 102.5, 54.4, "G4 vs G1（FF）/ G2（BF）；主场景 S2", fs)
    txt(ax, 102.5, 50.2, "碎片与准入率 / 正常释放块数配对；20/20 种子配对更低", fs_small)

    b2 = (47, 26, 111, 17)
    box(ax, b2, LIFE, "#FFFFFF", lw)
    txt(ax, 102.5, 39.8, "支路 2｜严格单开关消融", fs_h, color=LIFE, bold=True)
    txt(ax, 102.5, 35.7, "G4 vs A1–A5：关在线画像 / 行为先验 / 锚点 LRU / 站点聚簇 / 合并腾空", fs_small)
    txt(ax, 102.5, 31.8, "另设 G6 纯站点组合对照", fs_small)
    txt(ax, 102.5, 28.1, "G5* 是意图寿命档参考，不是理论上界", fs_small)

    # 底排三框共享一条水平因果行：去整理支路、H4 粒度、H3② 相位再学习。
    b3 = (47, 4, 37, 18)
    h4 = (87, 4, 34, 18)
    h3 = (124, 4, 34, 18)
    for rect, color, fill in [(b3, LIFE, "#FFFFFF"), (h4, FOCUS, PALE_FOCUS), (h3, FOCUS, PALE_FOCUS)]:
        box(ax, rect, color, fill, lw)
    txt(ax, 65.5, 18.2, "支路 3｜去整理混杂", fs_h, color=LIFE, bold=True)
    txt(ax, 65.5, 13.8, "A5（关整理） vs G1 / G2", fs_small)
    txt(ax, 65.5, 9.5, "双方均不整理", fs_small)
    txt(ax, 65.5, 6.4, "检验寿命分流净收益", fs_small)
    txt(ax, 104, 18.2, "H4｜粒度敏感性", fs_h, color=FOCUS, bold=True)
    txt(ax, 104, 13.5, "K = 2 / 3 / 5", fs)
    txt(ax, 104, 9.4, "S1、S2、S5", fs_small)
    txt(ax, 104, 6.2, "碎片与单位滞留代价", fs_small)
    txt(ax, 141, 18.2, "H3②｜相位再学习", fs_h, color=FOCUS, bold=True)
    txt(ax, 141, 13.4, "S6：5000→FAST", fs_small)
    txt(ax, 141, 10.0, "12000→SLOW", fs_small)
    txt(ax, 141, 6.3, "比较 G4 与 A1 翻转滞后", fs_small)

    arrow(ax, (22.5, 80), (22.5, 74), CAP, lw, 10)
    arrow(ax, (102.5, 80), (102.5, 77), LIFE, lw, 10)
    arrow(ax, (22.5, 50), (22.5, 45), CAP, lw, 10)

    # 寿命链母线位于容量线右缘（x=43）与寿命框左缘（x=47）之间的净空走廊。
    line(ax, [(102.5, 65), (102.5, 63), (45.2, 63), (45.2, 1.4)], LIFE, lw)
    for y in (54.5, 34.5, 13.0):
        arrow(ax, (45.2, y), (47, y), LIFE, lw, 10)
    # 底排 H4/H3 的母线改走三个底框下方的窄走廊 y=1.4；
    # 若沿 y=13 直接横穿会进入支路 3 框体，因此只从下方进入 H4/H3 的底边。
    line(ax, [(45.2, 1.4), (141, 1.4)], FOCUS, lw)
    arrow(ax, (104, 1.4), (104, 4), FOCUS, lw, 10)
    arrow(ax, (141, 1.4), (141, 4), FOCUS, lw, 10)

    out.mkdir(parents=True, exist_ok=True)
    base = out / "fig_f8_design_matrix"
    fig.savefig(base.with_suffix(".pdf"))
    fig.savefig(base.with_suffix(".png"), dpi=220)
    plt.close(fig)


def write_drawio(out: Path) -> None:
    """写出与报告版同阅读顺序的可编辑 draw.io 源文件。"""

    mxfile = ET.Element("mxfile", host="SimOS", agent="plot_f8_design.py", version="24.0.0")
    diagram = ET.SubElement(mxfile, "diagram", id="simos-f8", name="F8")
    model = ET.SubElement(
        diagram, "mxGraphModel", dx="1000", dy="1100", grid="1", gridSize="10",
        guides="1", tooltips="1", connect="1", arrows="1", fold="1", page="1",
        pageScale="1", pageWidth="900", pageHeight="960", math="0", shadow="0",
    )
    root = ET.SubElement(model, "root")
    ET.SubElement(root, "mxCell", id="0")
    ET.SubElement(root, "mxCell", id="1", parent="0")

    nodes = [
        ("input",
         "公共输入｜固定负载 S1–S6（参数冻结） · 留出场景 H-S1 / H-S2（从不调参）<br>"
         "T = 20000 tick｜20 种子（2026001–2026020）/ 1540 局<br>"
         "§13.2 单局校准 5.111 s > 5.0 s，自动采用 20 种子；非冒烟、非 30 种子",
         20, 30, 860, 92, DARK, PALE_INPUT),
        ("cap",
         "<b>容量线｜检验 H2</b><br>G4（OURS） vs G3（FQ）<br>"
         "严格单变量差异<br>零预留共享公共池 / 私有固定配额片池<br>寿命推断 · 聚簇 · 腾空逻辑相同",
         20, 158, 260, 205, CAP, PALE_CAP),
        ("s5",
         "<b>主场景 S5｜偏斜洪峰</b><br>配对指标<br>准入率 · OOM 拒绝 · 释放块数",
         42, 412, 216, 140, CAP, "#FFFFFF"),
        ("life",
         "<b>寿命线｜检验 H1 / H3 / H4</b><br>G4：寿命分区 + 在线学习 + 站点聚簇 + 合并腾空",
         310, 138, 570, 116, LIFE, PALE_LIFE),
        ("b1",
         "<b>支路 1｜H1 基线对照</b><br>G4 vs G1（FF）/ G2（BF）；主场景 S2<br>"
         "碎片与准入率 / 正常释放块数配对报告；20/20 种子配对更低",
         310, 294, 570, 142, LIFE, "#FFFFFF"),
        ("b2",
         "<b>支路 2｜严格单开关消融</b><br>"
         "G4 vs A1–A5：逐个关闭在线画像 / 行为先验 / 锚点 LRU<br>"
         "站点聚簇 / 合并腾空；另设 G6 纯站点组合对照<br>G5* 是意图寿命档参考，不是理论上界",
         310, 476, 570, 156, LIFE, "#FFFFFF"),
        ("b3",
         "<b>支路 3｜去整理混杂组合归因</b><br>A5（关整理）vs G1（FF）/ G2（BF）<br>"
         "双方均不整理，检验寿命分流本身的净收益",
         310, 672, 570, 128, LIFE, "#FFFFFF"),
        ("h4",
         "<b>H4｜粒度敏感性</b><br>K = 2 / 3 / 5；S1、S2、S5<br>碎片与单位释放滞留代价",
         310, 830, 280, 104, FOCUS, PALE_FOCUS),
        ("h3",
         "<b>H3②｜相位再学习</b><br>S6：5000→FAST，12000→SLOW<br>比较 G4 与 A1 的翻转滞后",
         600, 830, 280, 104, FOCUS, PALE_FOCUS),
    ]
    for ident, value, x, y, w, h, stroke, fill in nodes:
        style = (
            "rounded=0;whiteSpace=wrap;html=1;shadow=0;glass=0;"
            f"fontFamily=SimSun;fontSize=13;strokeColor={stroke};fillColor={fill};"
            f"strokeWidth=1.0;align=center;verticalAlign=middle;spacing=5;"
        )
        cell = ET.SubElement(root, "mxCell", id=ident, value=value, style=style,
                             vertex="1", parent="1")
        ET.SubElement(cell, "mxGeometry", x=str(x), y=str(y), width=str(w), height=str(h),
                      **{"as": "geometry"})

    # 页面内主连接按阅读顺序组织；每条边只表示“输入/根干预 -> 检验支路”。
    edges = [
        ("input", "cap", CAP, "exitX=0.123;exitY=1;entryX=0.5;entryY=0;"),
        ("input", "life", LIFE, "exitX=0.698;exitY=1;entryX=0.5;entryY=0;"),
        ("cap", "s5", CAP, "exitX=0.5;exitY=1;entryX=0.5;entryY=0;"),
        ("life", "b1", LIFE, "exitX=0;exitY=0.7;entryX=0;entryY=0.5;"),
        ("life", "b2", LIFE, "exitX=0;exitY=0.8;entryX=0;entryY=0.5;"),
        ("life", "b3", LIFE, "exitX=0;exitY=0.9;entryX=0;entryY=0.5;"),
        ("life", "h4", FOCUS, "exitX=0;exitY=0.95;entryX=0;entryY=0.5;"),
        ("life", "h3", FOCUS, "exitX=0;exitY=0.95;entryX=0;entryY=0.5;"),
    ]
    for idx, (src, dst, color, ports) in enumerate(edges):
        style = (
            "edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;"
            "html=1;shadow=0;endArrow=block;endFill=1;strokeWidth=1.0;"
            f"strokeColor={color};{ports}"
        )
        cell = ET.SubElement(root, "mxCell", id=f"e{idx}", edge="1", parent="1",
                             source=src, target=dst, style=style)
        ET.SubElement(cell, "mxGeometry", relative="1", **{"as": "geometry"})

    ET.indent(mxfile, space="  ")
    ET.ElementTree(mxfile).write(out / "fig_f8_design_matrix.drawio", encoding="utf-8",
                                 xml_declaration=True)


def main() -> None:
    here = Path(__file__).resolve().parent
    results = here.parent / "results"
    draw_report(results / "paper_figures")
    draw_ppt(results / "ppt_figures")
    write_drawio(results / "paper_figures")
    print(results / "paper_figures/fig_f8_design_matrix.png")


if __name__ == "__main__":
    main()
