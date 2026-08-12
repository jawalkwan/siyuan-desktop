#!/usr/bin/env python3
"""从一张主图派生 SiYuan Desktop 的全部图标格式。

工作流：
  1. 你自己设计/覆盖 `electron/assets/icon.png`
     （建议正方形、>=1024px、带透明背景）。
  2. 运行本脚本，自动生成 electron-builder 需要的派生文件。

用法：
    python3 tools/make_icons.py

输出（全部写入 electron/assets/）：
    icon.icns    macOS 应用图标（多分辨率）
    icon.ico     Windows 应用图标（16~256 多尺寸）
    32x32.png / 128x128.png / 128x128@2x.png   小尺寸位图备份

依赖 Pillow：  pip install Pillow
"""

import os
import sys

from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
ASSETS = os.path.join(os.path.dirname(HERE), "electron", "assets")
SRC = os.path.join(ASSETS, "icon.png")


def main():
    if not os.path.exists(SRC):
        sys.exit(f"找不到源图标：{SRC}\n请先把你的图标放成 electron/assets/icon.png")

    img = Image.open(SRC).convert("RGBA")
    w, h = img.size
    if w != h:
        sys.exit(f"icon.png 必须是正方形，当前尺寸 {w}x{h}")
    if w < 512:
        print(f"⚠️  源图标只有 {w}px，建议 >=1024px 以保证 .icns/.ico 清晰")

    # macOS .icns：Pillow 会以 1024 主图自动构建多分辨率表示。
    master = img.resize((1024, 1024), Image.LANCZOS)
    master.save(os.path.join(ASSETS, "icon.icns"))

    # Windows .ico：内嵌一组尺寸。
    ico_master = img.resize((256, 256), Image.LANCZOS)
    ico_master.save(
        os.path.join(ASSETS, "icon.ico"),
        sizes=[
            (16, 16), (24, 24), (32, 32), (48, 48),
            (64, 64), (128, 128), (256, 256),
        ],
    )

    # 小尺寸位图备份（按需使用，非打包必需）。
    for size, name in [
        (32, "32x32.png"),
        (128, "128x128.png"),
        (256, "128x128@2x.png"),
    ]:
        img.resize((size, size), Image.LANCZOS).save(os.path.join(ASSETS, name))

    print("已从 icon.png 生成图标集：")
    for f in ["icon.icns", "icon.ico", "32x32.png", "128x128.png", "128x128@2x.png"]:
        print("   ", f)
    print("\n下一步：运行 `npm run dist` 重新打包，新图标才会烤进 app。")


if __name__ == "__main__":
    main()
