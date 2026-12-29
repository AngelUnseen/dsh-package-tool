#!/bin/bash
# 仅在一次性 node:24-bookworm 容器中运行，仓库 templates/app 只读挂载到 /app。
set -euo pipefail
[[ -f /.dockerenv && ! -e /usr/bin/pkexec && ! -e /usr/bin/deepseek-harness && $EUID == 0 ]]
cd /tmp
trap 'if [[ -f /home/node/update/update.log ]]; then cat /home/node/update/update.log; fi' EXIT
for file in deb-update.sh update-launcher.sh deb-preinstall.sh deb-postinstall.sh; do
  sed 's/\r$//' "/app/$file" > "$file"
  bash -n "$file"
done
cp /app/updater.cjs .
dir='pkg/opt/DeepSeek Harness'
mkdir -p "$dir/resources" pkg/DEBIAN pkg/usr/share/applications
cp deb-update.sh "$dir/resources/"
touch "$dir/chrome-sandbox" 'pkg/usr/share/applications/DeepSeek Harness.desktop'
cat > "$dir/DeepSeek Harness" <<'EOF'
#!/bin/bash
if [[ ${ELECTRON_RUN_AS_NODE:-} == 1 ]]; then
  printf '%s %s %s\n' "$(id -u)" "$DSH_HOME" "$XDG_CONFIG_HOME" > /home/node/plugin-context
  exit
fi
id -u > /home/node/restarted
sleep 4
EOF
cp deb-preinstall.sh pkg/DEBIAN/preinst
sed -e 's/${sanitizedProductName}/DeepSeek Harness/g' -e 's/${executable}/DeepSeek Harness/g' -e 's/__HAS_PLUGINS__/no/g' deb-postinstall.sh > pkg/DEBIAN/postinst
chmod 755 pkg/DEBIAN/* "$dir/resources/deb-update.sh" "$dir/DeepSeek Harness"
for version in 1.0.0 1.1.0 1.1.0~rc.1; do
  if [[ $version == 1.1.0 ]]; then sed -i 's/^has_plugins=no/has_plugins=yes/' pkg/DEBIAN/postinst; fi
  printf 'Package: deepseek-harness\nVersion: %s\nArchitecture: amd64\nMaintainer: Test <test@example.org>\nDescription: Upgrade test\n' "$version" > pkg/DEBIAN/control
  dpkg-deb --build pkg "$version.deb"
done
sed -i 's/Architecture: amd64/Architecture: arm64/' pkg/DEBIAN/control
dpkg-deb --build pkg wrong-arch.deb
sed -i 's/Architecture: arm64/Architecture: amd64/;s/Package: deepseek-harness/Package: other-app/' pkg/DEBIAN/control
dpkg-deb --build pkg wrong-name.deb
runuser -u node -- bash -c 'mkdir -p ~/Desktop ~/.dsh/profiles/pmx ~/update; echo keep > ~/.dsh/profiles/pmx/config'
DSH_INSTALL_USER=node dpkg -i 1.0.0.deb
shortcut='/home/node/Desktop/DeepSeek Harness.desktop'
echo custom >> "$shortcut"
uid=$(id -u node)
helper='/opt/DeepSeek Harness/resources/deb-update.sh'
runuser -u node -- sh -c 'echo $$ > /home/node/pid; exec sleep 60' &
while [[ ! -s /home/node/pid ]]; do sleep .1; done
pid=$(cat /home/node/pid)
check_error() {
  local file=$1 version=$2 expected=$3 hash
  hash=$(sha256sum < "$file")
  if PKEXEC_UID=$uid "$helper" "$(stat -c %s "$file")" "${4:-${hash%% *}}" "$version" "$pid" '' '' < "$file" > result; then exit 1; fi
  grep -F "$expected" result
}
check_error 1.0.0.deb 1.0.0 未高于
check_error wrong-arch.deb 1.1.0-rc.1 架构不匹配
check_error wrong-name.deb 1.1.0-rc.1 包名
check_error 1.1.0.deb 1.2.0 版本不一致
check_error 1.1.0.deb 1.1.0 复核失败 "$(printf %064d 0)"
check_error 1.1.0~rc.1.deb 1.1.0-rc.1 未收到安装确认
kill "$pid"
# 用管道模拟授权边界，普通用户运行真正的 Node 交接和 Bash 启动器，容器 root 只调用固定的测试包安装程序。
mkfifo incoming outgoing
chown node incoming outgoing
cat > /usr/bin/pkexec <<'EOF'
#!/bin/bash
if [[ ${CANCEL:-} == yes ]]; then exit 126; fi
echo "$5" > /home/node/parent
exec 3<&0
cat <&3 > /tmp/incoming &
writer=$!
cat /tmp/outgoing
kill "$writer" 2>/dev/null || true
EOF
chmod 755 /usr/bin/pkexec
cat > test.cjs <<'EOF'
const fs = require('fs')
const installerPath = '/home/node/update/update.deb'
const data = fs.readFileSync(installerPath)
const info = {sizeBytes:data.length, sha256:require('crypto').createHash('sha256').update(data).digest('hex'), version:'1.1.0'}
const update = require('./updater.cjs').launchDebUpdate({installerPath,info,canQuit:()=>true})
if (process.env.CANCEL) require('assert').rejects(update, {cancelled:true})
EOF
cp 1.1.0.deb /home/node/update/update.deb
runuser -u node -- env CANCEL=yes node test.cjs
runuser -u node -- node test.cjs &
parent=$!
while [[ ! -s /home/node/parent ]]; do sleep .1; done
hash=$(sha256sum < 1.1.0.deb)
PKEXEC_UID=$uid "$helper" "$(stat -c %s 1.1.0.deb)" "${hash%% *}" 1.1.0 "$(cat /home/node/parent)" '/home/node/custom dsh' /home/node/config < incoming > outgoing
wait "$parent"
for i in {1..100}; do
  [[ -e /home/node/update ]] || break
  sleep .1
done
[[ $(cat /home/node/restarted) == "$uid" && ! -e /home/node/update ]]
[[ $(cat /home/node/plugin-context) == "$uid /home/node/custom dsh /home/node/config" ]]
grep keep /home/node/.dsh/profiles/pmx/config
grep custom "$shortcut"
[[ $(dpkg-query -W -f='${Version}' deepseek-harness) == 1.1.0 ]]
echo 'DEB upgrade passed'
