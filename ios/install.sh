#!/bin/bash
# 装手机＝重签＋安装＋启动，一条命令走完（2026-11-23 高律师：每次装都顺手续签）。
# 个人签 7 天过期，-allowProvisioningUpdates 会在签名过期时自动续一张新描述文件，
# 所以别直接 ios-deploy 旧包——先过 xcodebuild，再装。
#
# 用法：
#   ./install.sh                  # 默认 iPhone 14 Pro Max（USB）
#   ./install.sh <设备UDID>        # 换机时装别的
#
# 前提：手机用 USB 连着且已解锁（iOS 的 DDI 在锁屏状态下挂不上，会报 device locked）。
set -euo pipefail

DEVICE="${1:-00008120-001849343AE0C01E}"
TEAM="5L83JYDB49"
DD="/tmp/areco-dd-device"
APP="$DD/Build/Products/Debug-iphoneos/Areco.app"
BUNDLE="cn.gao.areco"

cd "$(dirname "$0")"

if ! xcrun xcdevice list --timeout 5 2>/dev/null | grep -q "$DEVICE"; then
  echo "设备 ${DEVICE} 没连上：插 USB、解锁后重跑。" >&2
  exit 1
fi

# 每次装都强制换新描述文件（2026-12-11 高律师「以后都要续期」）：
# -allowProvisioningUpdates 只在 profile 过期/失效时才续，仍有效的会原样复用，装完可能只剩两三天。
# 先把本 app 的旧 profile 挪进单份备份槽，逼 Apple 重新签发满 7 天。
PROFILE_DIR="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
PROFILE_BACKUP="$HOME/Library/Caches/agent-tmp/areco-profile-backup"
if [ -d "$PROFILE_DIR" ]; then
  for p in "$PROFILE_DIR"/*.mobileprovision; do
    [ -e "$p" ] || continue
    if security cms -D -i "$p" 2>/dev/null | grep -q "$BUNDLE"; then
      mkdir -p "$PROFILE_BACKUP"
      rm -f "$PROFILE_BACKUP"/*.mobileprovision 2>/dev/null || true
      mv "$p" "$PROFILE_BACKUP/"
      echo "旧描述文件已挪走，重新签发：$(basename "$p")"
    fi
  done
fi

# generic 目标不依赖设备可用性：锁屏也能构建，装的时候才需要解锁
xcodebuild -project Areco.xcodeproj -scheme Areco \
  -destination 'generic/platform=iOS' \
  -derivedDataPath "$DD" \
  -allowProvisioningUpdates \
  DEVELOPMENT_TEAM="$TEAM" \
  build

EXP=$(security cms -D -i "$APP/embedded.mobileprovision" | plutil -extract ExpirationDate raw -)
echo "签名有效期至 ${EXP}（UTC，北京时间 +8）"

# 安装器按系统版本选：iOS 17+ 用 devicectl（iOS 16 不支持 CoreDevice），16 及以下用 ios-deploy。
# ios-deploy 在 iOS 18 上会卡在 lldb 连接（实测等 4 分钟无进展），别再拿它装新系统。
OSVER=$(xcrun xcdevice list --timeout 5 2>/dev/null | python3 -c '
import json, sys
dev = sys.argv[1]
try:
    data = json.load(sys.stdin)
except Exception:
    data = []
print(next((d.get("operatingSystemVersion", "") for d in data if d.get("identifier") == dev), ""))
' "$DEVICE")
MAJOR="${OSVER%%.*}"
case "$MAJOR" in
  ''|*[!0-9]*) MAJOR=0 ;;
esac

if [ "${MAJOR}" -ge 17 ]; then
  xcrun devicectl device install app --device "$DEVICE" "$APP"
  if ! xcrun devicectl device process launch --device "$DEVICE" "$BUNDLE"; then
    echo "装好了，但没能自动启动（多半是锁屏）；解锁后点一下图标。" >&2
  fi
else
  ios-deploy --id "$DEVICE" --bundle "$APP" --no-wifi --justlaunch
fi
echo "已装到 ${DEVICE} 并启动（${BUNDLE}，iOS ${OSVER}）"
