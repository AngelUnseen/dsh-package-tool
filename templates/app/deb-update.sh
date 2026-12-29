#!/bin/bash
# 仅由 pkexec 运行已安装的副本。标准输入依次接收固定长度的包和交接确认。
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
fail() { echo "ERROR $*"; exit 1; }
[[ $EUID == 0 && ${PKEXEC_UID:-} =~ ^[1-9][0-9]*$ && $# == 6 ]] || fail '无法识别安装用户'
size=$1 sha=$2 version=$3 pid=$4
[[ $size =~ ^[1-9][0-9]{0,15}$ && $sha =~ ^[0-9a-f]{64}$ && $pid =~ ^[1-9][0-9]*$ ]] || fail '更新参数无效'
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.-]+)?$ ]] || fail '目标版本无效'
[[ $(stat -c %u "/proc/$pid") == "$PKEXEC_UID" ]] || fail '应用进程已退出'
work=$(mktemp -d /var/tmp/dsh-update.XXXXXXXX)
trap 'rm -f -- "$work/update.deb"; rmdir "$work"' EXIT
deb=$work/update.deb
timeout 240 head -c "$size" > "$deb" || fail '无法暂存安装包，请检查磁盘空间'
[[ $(stat -c %s "$deb") == "$size" && $(sha256sum < "$deb") == "$sha  -" ]] || fail '更新包复核失败'
pkg=deepseek-harness
[[ $(dpkg-deb -f "$deb" Package) == "$pkg" && $(dpkg-deb -f "$deb" Architecture) == amd64 ]] || fail '包名或架构不匹配'
target=$(dpkg-deb -f "$deb" Version)
# electron-builder LinuxTargetHelper 将 DEB 版本中的每个连字符替换为 ~。
[[ $target == "${version//-/\~}" ]] || fail '包内版本与发布版本不一致'
installed=$(dpkg-query -W -f='${Version}' "$pkg") || fail '未找到已安装版本'
dpkg --compare-versions "$target" gt "$installed" || fail '目标版本未高于已安装版本'
check_lock() {
  if lslocks -n -o PATH | grep -Eq '^/var/lib/dpkg/lock(-frontend)?$'; then
    fail '系统包管理器正忙，请稍后重试'
  fi
}
check_lock
echo READY
read -r -t 30 reply && [[ $reply == GO ]] || fail '未收到安装确认'
running() {
  [[ -d /proc/$pid ]] && return 0
  local file exe
  for file in /proc/[0-9]*/exe; do
    exe=$(readlink "$file" 2>/dev/null) || continue
    case "$exe" in
      '/opt/DeepSeek Harness/DeepSeek Harness'|'/opt/DeepSeek Harness/resources/runtime/'*/node) return 0 ;;
    esac
  done
  return 1
}
for i in {1..150}; do
  running || break
  sleep 0.2
done
if running; then fail '应用退出超时'; fi
check_lock
export DSH_INSTALL_USER="$PKEXEC_UID"
if [[ $5 == /* ]]; then export DSH_HOME="$5"; fi
if [[ $6 == /* ]]; then export XDG_CONFIG_HOME="$6"; fi
umask 022
echo INSTALL
dpkg -i "$deb" </dev/null >&2 || fail '安装失败，请检查日志及软件包配置状态'
[[ $(dpkg-query -W -f='${Status} ${Version}' "$pkg") == "install ok installed $target" ]] || fail '新版未完成配置'
echo DONE
