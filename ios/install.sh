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

# generic 目标不依赖设备可用性：锁屏也能构建，装的时候才需要解锁
xcodebuild -project Areco.xcodeproj -scheme Areco \
  -destination 'generic/platform=iOS' \
  -derivedDataPath "$DD" \
  -allowProvisioningUpdates \
  DEVELOPMENT_TEAM="$TEAM" \
  build

EXP=$(security cms -D -i "$APP/embedded.mobileprovision" | plutil -extract ExpirationDate raw -)
echo "签名有效期至 ${EXP}（UTC，北京时间 +8）"

# iOS 16 不支持 devicectl（CoreDevice 只到 iOS 17+），统一走 ios-deploy
ios-deploy --id "$DEVICE" --bundle "$APP" --no-wifi --justlaunch
echo "已装到 ${DEVICE} 并启动（${BUNDLE}）"
