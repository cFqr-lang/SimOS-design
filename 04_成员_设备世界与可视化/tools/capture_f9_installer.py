#!/usr/bin/env python3
"""捕获仓库官方 SimOS NSIS 安装向导的可见窗口。

脚本不伪造窗体：它在 Windows 枚举真实顶层窗口，只接受标题同时含 SimOS 且宽度
至少 500 px 的可见窗口，并用屏幕原始像素保存其客户可见外框。运行前须先从仓库
`安装程序/` 的三个官方分片合并出 `SimOS-Setup-1.0.0.exe` 并核验 manifest SHA-256。
"""

from __future__ import annotations

import argparse
import ctypes
from ctypes import wintypes
import time
from pathlib import Path

from PIL import ImageGrab


def windows() -> list[tuple[str, tuple[int, int, int, int], int]]:
    user32 = ctypes.windll.user32
    found: list[tuple[str, tuple[int, int, int, int], int]] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def callback(hwnd: int, _lparam: int) -> bool:
        if not user32.IsWindowVisible(hwnd):
            return True
        length = user32.GetWindowTextLengthW(hwnd)
        if length <= 0:
            return True
        buf = ctypes.create_unicode_buffer(length + 1)
        user32.GetWindowTextW(hwnd, buf, length + 1)
        rect = wintypes.RECT()
        user32.GetWindowRect(hwnd, ctypes.byref(rect))
        width, height = rect.right - rect.left, rect.bottom - rect.top
        if width >= 500 and height >= 300:
            found.append((buf.value, (rect.left, rect.top, rect.right, rect.bottom), hwnd))
        return True

    user32.EnumWindows(callback, 0)
    return found


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--timeout", type=float, default=30)
    args = parser.parse_args()

    # 让 GetWindowRect 与 ImageGrab 都使用物理像素，避免 125%/150% 缩放的边框错位。
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)
    except Exception:
        pass

    deadline = time.time() + args.timeout
    chosen = None
    while time.time() < deadline:
        candidates = [
            item for item in windows()
            if "simos" in item[0].lower()
            and any(token in item[0] for token in ("安装", "Setup", "安装程序", "Installer"))
        ]
        if candidates:
            # 标题命中的窗口中按面积取最大者，避开潜在的通知/隐藏辅助窗。
            chosen = max(candidates, key=lambda x: (x[1][2] - x[1][0]) * (x[1][3] - x[1][1]))
            break
        time.sleep(0.2)
    if chosen is None:
        names = [f"{title} {rect}" for title, rect, _ in windows()]
        raise SystemExit("未找到 SimOS NSIS 可见窗口；当前可见窗口：" + " | ".join(names))

    title, rect, hwnd = chosen
    # 测试机可能同时有置顶的聊天/壁纸窗口。截图前只把已确认属于官方安装器的
    # hwnd 临时提到最前，等待一帧完成合成，抓取后立即取消 TOPMOST；不移动/缩放窗口。
    user32 = ctypes.windll.user32
    HWND_TOPMOST, HWND_NOTOPMOST = -1, -2
    SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW = 0x0002, 0x0001, 0x0040
    user32.ShowWindow(hwnd, 9)
    user32.SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW)
    user32.SetForegroundWindow(hwnd)
    time.sleep(1.0)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    # 直接用窗口句柄抓取该 HWND，而不是抓屏幕矩形；这样即使用户桌面有
    # “始终置顶”的聊天/壁纸窗口，也不会把遮挡者误存成安装向导。
    image = ImageGrab.grab(window=hwnd)
    user32.SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW)
    image.save(args.output, format="PNG")
    print(f"captured title={title!r} rect={rect} pixels={image.size} -> {args.output}")


if __name__ == "__main__":
    main()
