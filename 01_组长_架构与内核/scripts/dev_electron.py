"""PyCharm 启动适配器。

部分 PyCharm 安装没有 Node.js 插件，因此无法识别 NodeJSConfigurationType。
这个 Python 入口只负责查找 Node.js 并转发给已有的 dev-electron.mjs，Vite
和 Electron 的实际生命周期仍由 JavaScript 脚本管理。
"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path


def find_node() -> str:
    """优先使用 PATH 中的 Node.js，找不到时兼容本机常见安装路径。"""

    node = shutil.which("node")
    if node:
        return node

    fallback = Path(r"D:\Node.js\node.exe")
    if fallback.exists():
        return str(fallback)

    raise FileNotFoundError("找不到 node.exe，请把 Node.js 加入 PATH。")


def main() -> int:
    """在仓库根目录启动组长工作区开发脚本，并透传退出码。"""

    leader_dir = Path(__file__).resolve().parents[1]
    root_dir = leader_dir.parent
    script = leader_dir / "scripts" / "dev-electron.mjs"

    command = [find_node(), str(script)]
    process = subprocess.Popen(command, cwd=root_dir)
    try:
        return process.wait()
    except KeyboardInterrupt:
        process.terminate()
        return process.wait()


if __name__ == "__main__":
    sys.exit(main())
