#!/usr/bin/env bash
#
# bin/package.sh — 打包 SiYuan Desktop 为可分发包
#
# 用法:
#   bin/package.sh            # 自动按当前系统打包 (macOS -> dmg, Windows -> nsis)
#   bin/package.sh mac       # 仅打包 macOS .dmg
#   bin/package.sh win       # 仅打包 Windows .nsis
#   bin/package.sh all       # 同时打包 macOS + Windows (Windows 需在 macOS 上装 wine)
#
# 产物输出到 release/ 目录 (由 package.json 的 build.directories.output 决定)。
#
set -euo pipefail

# 切到仓库根目录 (本脚本位于 bin/ 下)
cd "$(dirname "$0")/.."

TARGET="${1:-auto}"

if [ "$TARGET" = "auto" ]; then
  OS="$(uname -s)"
  case "$OS" in
    Darwin) TARGET="mac" ;;
    MINGW* | MSYS* | CYGWIN* | *) TARGET="win" ;;
  esac
  echo ">> 自动识别目标平台: $TARGET"
fi

echo ">> 构建前端 (tsc + vite)..."
npm run build

echo ">> 开始打包 ($TARGET)..."
case "$TARGET" in
  mac)
    npx electron-builder --mac
    ;;
  win)
    npx electron-builder --win
    ;;
  all)
    npx electron-builder --mac --win
    ;;
  *)
    echo "未知目标: $TARGET (可选: auto | mac | win | all)" >&2
    exit 1
    ;;
esac

echo ">> 打包完成。产物位于 release/"
