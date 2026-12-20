#!/usr/bin/env bash
# dsh-session-status-title —— 卸载脚本（默认 profile: desktop）
set -euo pipefail

PROFILE="${1:-desktop}"
DSH_HOME_DIR="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$DSH_HOME_DIR/profiles/$PROFILE"
PKG_NAME="dsh-session-status-title"

[ -d "$PROFILE_DIR" ] || { echo "找不到 profile 目录 $PROFILE_DIR" >&2; exit 1; }

PKG_PATH="$PROFILE_DIR/package.json" PKG_NAME="$PKG_NAME" node --input-type=module <<'NODE'
import fs from 'node:fs'

const { PKG_PATH, PKG_NAME } = process.env
const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'))

if (pkg.dependencies) delete pkg.dependencies[PKG_NAME]
const bundles = pkg.dsh?.profile?.bundles
if (Array.isArray(bundles)) pkg.dsh.profile.bundles = bundles.filter(name => name !== PKG_NAME)

fs.writeFileSync(PKG_PATH, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
console.log('→ 已从 dependencies 与 bundles 移除 ' + PKG_NAME)
NODE

TARGET="$PROFILE_DIR/node_modules/$PKG_NAME"
if [ -e "$TARGET" ]; then
  rm -rf "$TARGET"
  echo "→ 已删除 $TARGET"
fi

cat <<EOF

完成。请完全退出 DSH 再重新打开。

注意：卸载后内置的 session-title-llm 仍是禁用状态，会话会退化为
「首条消息的前几个词」这种兜底标题。要恢复内置行为，把 profile 的
cordis.patch.yml 里 session-title-llm 那行恢复启用。
EOF
