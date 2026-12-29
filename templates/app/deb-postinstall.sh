#!/bin/bash
set -eu
[[ $1 == configure ]] || exit 0
dir='/opt/${sanitizedProductName}'
exe="$dir/${executable}"
# 确保普通用户可以启动主程序，并保留管理员指定的权限。
if ! dpkg-statoverride --list "$exe" >/dev/null; then
  chmod 0755 "$exe"
fi
update-alternatives --install /usr/bin/deepseek-harness deepseek-harness "$exe" 100
chmod 4755 "$dir/chrome-sandbox"
if command -v update-mime-database >/dev/null; then update-mime-database /usr/share/mime || true; fi
if command -v update-desktop-database >/dev/null; then update-desktop-database || true; fi

has_plugins=__HAS_PLUGINS__
# 优先使用发起安装的普通用户。图形安装器未保留用户时只接受唯一的桌面会话。
user=${DSH_INSTALL_USER:-${SUDO_USER:-${PKEXEC_UID:-}}}
if [[ -z $user ]] && command -v loginctl >/dev/null; then
  mapfile -t users < <(loginctl list-sessions --no-legend 2>/dev/null | awk '$4 ~ /^seat/ {print $3}' | sort -u)
  if [[ ${#users[@]} == 1 ]]; then user=${users[0]}; fi
fi
entry=$(getent passwd "$user" || true)
IFS=: read -r name _ uid _ _ home _ <<< "$entry"
if [[ -z $name || $uid == 0 || ! -d $home ]]; then
  echo '无法确定桌面用户，已跳过桌面快捷方式。' >&2
  if [[ $has_plugins == yes ]]; then
    echo '警告：无法确认插件所属用户，已跳过插件安装。应用本体已安装，以目标用户登录后运行 sudo env DSH_INSTALL_USER="$(id -un)" dpkg --configure deepseek-harness 可重新安装。' >&2
  fi
  exit 0
fi
launcher='/usr/share/applications/DeepSeek Harness.desktop'
state=/var/lib/deepseek-harness/shortcuts
# 以普通用户身份解析 XDG 配置和写入桌面，避免 root 跟随用户目录中的链接。
if shortcut=$(runuser -u "$name" -- env -i HOME="$home" LANG=C.UTF-8 PATH=/usr/bin:/bin \
  XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$home/.config}" bash -eu -c '
    desktop=$(xdg-user-dir DESKTOP 2>/dev/null || true)
    if [[ -z $desktop || ( $desktop == "$HOME" && ! -f "$XDG_CONFIG_HOME/user-dirs.dirs" ) ]]; then
      desktop="$HOME/Desktop"
      if [[ -d "$HOME/桌面" ]]; then desktop="$HOME/桌面"; fi
    fi
    [[ $desktop == /* && ! $desktop -ef $HOME && -d $desktop ]] || exit 1
    target="$desktop/DeepSeek Harness.desktop"
    [[ ! -e $target && ! -L $target ]] || exit 0
    set -C
    cat "$1" > "$target"
    chmod u+x "$target"
    printf "%s" "$target"
  ' bash "$launcher"); then
  if [[ -n $shortcut ]]; then
    mkdir -p "$state"
    sha256sum < "$launcher" > "$state/$uid"
    printf '%s\n' "$shortcut" >> "$state/$uid"
  fi
else
  echo '未能创建桌面快捷方式，可从应用菜单启动 DeepSeek Harness。' >&2
fi
if [[ $has_plugins == no ]]; then
  echo '未配置要安装的插件。'
  exit 0
fi
echo "正在为 $name 安装 DeepSeek Harness 插件…"
cd "$dir"
if runuser -u "$name" -- env -i HOME="$home" USER="$name" LOGNAME="$name" LANG=C.UTF-8 \
  PATH=/usr/local/bin:/usr/bin:/bin ELECTRON_RUN_AS_NODE=1 \
  DSH_HOME="${DSH_HOME:-$home/.dsh}" XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$home/.config}" \
  "$exe" -e '
    const path = require("node:path")
    const resources = path.resolve("resources")
    const archive = path.join(resources, "app.asar")
    const config = require(path.join(archive, "app-config.json"))
    const { migrateDataDir } = require(path.join(archive, "data-dir.cjs"))
    // 与壳层一致：旧版 dsh-offline 数据先迁移到 DeepSeek Harness，再写入 npm 配置。
    const data = migrateDataDir(process.env.XDG_CONFIG_HOME, config.profile).dir
    const runtime = require(path.join(archive, "runtime.cjs"))(resources, data, console.log)
    runtime.installPlugins().catch(error => {
      console.error("插件安装失败，请检查插件源后重新配置安装包。", error.message)
      process.exitCode = 1
    })
  '; then
  echo '插件安装完成。'
else
  # 插件安装失败只告警，不让 postinst 以非零退出，避免 dpkg 留下半配置状态。
  echo "警告：插件安装失败，应用本体已安装。请检查插件源后重新以该用户运行安装包，或执行 sudo env DSH_INSTALL_USER=\"$name\" dpkg --configure deepseek-harness 重试。" >&2
fi
exit 0
