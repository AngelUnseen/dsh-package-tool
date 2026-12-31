#!/usr/bin/env bash
set -euo pipefail
[[ $# == 2 && $EUID != 0 && $(dpkg --print-architecture) == amd64 ]]
cat /etc/os-release
case "$1" in
  fangde) grep -Eiq 'nfschina|fangde|方德|^ID="?nfs"?$' /etc/os-release ;;
  ubuntu) grep -Eq '^ID=ubuntu$' /etc/os-release ;;
  *) exit 2 ;;
esac
deb=$(realpath "$2")
sha256sum "$deb"
dpkg-deb -f "$deb" Package Version Architecture Depends
pkg=$(dpkg-deb -f "$deb" Package)
[[ $pkg == deepseek-harness && $(dpkg-deb -f "$deb" Architecture) == amd64 ]]
if dpkg-query -W "$pkg" &>/dev/null; then
  echo "Use a clean test machine" >&2
  exit 1
fi
sudo -v
work=$(mktemp -d)
export DSH_HOME="$work/dsh" XDG_CONFIG_HOME="$work/config"
mkdir -p "$XDG_CONFIG_HOME" "$work/测试 桌面"
printf 'XDG_DESKTOP_DIR="%s/测试 桌面"\n' "$work" > "$XDG_CONFIG_HOME/user-dirs.dirs"
shortcut="$work/测试 桌面/DeepSeek Harness.desktop"
command -v xdg-user-dir >/dev/null
cleanup() {
  if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; fi
  if dpkg-query -W "$pkg" &>/dev/null; then sudo dpkg --purge "$pkg"; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
if [[ $1 == fangde ]]; then
  sudo --preserve-env=DSH_HOME,XDG_CONFIG_HOME dpkg -i "$deb"
else
  sudo --preserve-env=DSH_HOME,XDG_CONFIG_HOME apt-get install -y "$deb"
fi
[[ $(dpkg-query -W -f='${Status}' "$pkg") == 'install ok installed' ]]
exe='/opt/DeepSeek Harness/DeepSeek Harness'
desktop='/usr/share/applications/DeepSeek Harness.desktop'
[[ -x $shortcut && -O $shortcut ]]
cmp "$desktop" "$shortcut"
[[ /usr/bin/deepseek-harness -ef $exe ]]
grep -Fx 'Name=DeepSeek Harness' "$desktop"
grep -Fx "Exec=\"$exe\" %U" "$desktop"
grep -Fx 'Icon=/opt/DeepSeek Harness/resources/icon.png' "$desktop"
[[ -s '/opt/DeepSeek Harness/resources/icon.png' ]]
if dpkg-query -L "$pkg" | grep -E '^/usr/share/icons/hicolor/.+/apps/DeepSeek Harness\.png$'; then
  echo 'DEB 不应额外写入系统图标主题' >&2
  exit 1
fi
[[ -x $exe ]]
[[ $(stat -c '%a' "$exe") == 755 ]]
runtime="$(dirname "$exe")/resources/runtime/primary-runtime"
deps="$runtime/dependencies"
node="$deps/node/bin/node"
"$node" -e '
  const m = require(process.argv[1])
  const assert = require("node:assert/strict")
  assert.equal(m.platform, "linux")
  assert.equal(m.arch, "x64")
  assert.equal(process.version, "v"+m.node)
  assert.equal(process.argv[2], m.pnpm)
  assert.equal(process.argv[3], "Python "+m.python)
' "$runtime/runtime.json" "$("$deps/node/bin/pnpm" --version)" "$("$deps/python/bin/python3" --version)"
if [[ $1 == ubuntu || -d out/dshhub/server ]]; then
  node scripts/test-login.cjs "$exe"
  sudo dpkg --purge "$pkg"
  [[ ! -e $exe && ! -e $shortcut ]]
  echo 'DEB login and uninstall passed'
  exit 0
fi
echo 'Fangde offline smoke only: no dshhub login test'
"$exe" &
pid=$!
for i in {1..120}; do
  kill -0 "$pid"
  if grep -qs '本地工作台预热完成' "$XDG_CONFIG_HOME/DeepSeek Harness"/*/startup.log; then
    timeout 15 "$exe" --quit-for-uninstall
    timeout 20 tail --pid="$pid" -f /dev/null
    wait "$pid"
    pid=
    sudo dpkg --purge "$pkg"
    [[ ! -e $exe && ! -e $shortcut ]]
    echo 'DEB smoke test passed'
    exit 0
  fi
  sleep 1
done
echo 'Workspace startup timed out' >&2
exit 1
