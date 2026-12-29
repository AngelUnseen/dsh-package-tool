#!/bin/bash
# 由普通用户运行，脚本内容已由主进程读入，升级期间不依赖旧版 ASAR。
set -u
umask 077
deb=$1
log=${deb%/*}/update.log
exec 2>>"$log"
helper='/opt/DeepSeek Harness/resources/deb-update.sh'
notify_error() {
  echo "$1" >&2
  zenity --error --no-markup --title='DeepSeek Harness' --text="$1
日志：$log" || notify-send 'DeepSeek Harness' "$1 日志：$log" || true
}
[[ $EUID != 0 && -x /usr/bin/pkexec && -x $helper ]] || {
  echo 'ERROR 缺少系统授权组件或更新程序，请手动安装'
  exit 1
}
coproc ADMIN { exec /usr/bin/pkexec "$helper" "$2" "$3" "$4" "$5" "${DSH_HOME:-}" "${XDG_CONFIG_HOME:-}"; }
admin=$ADMIN_PID
exec 3>&"${ADMIN[1]}" 4<&"${ADMIN[0]}"
head -c "$2" -- "$deb" >&3 || true
if ! read -r message <&4 || [[ $message != READY ]]; then
  wait "$admin"
  case $? in
    126) echo 'CANCEL' ;;
    127) echo 'ERROR 未获得管理员授权，请检查系统授权组件' ;;
    *) echo "${message:-ERROR 更新程序启动失败}" ;;
  esac
  exit 1
fi
echo READY
read -r -t 20 reply && [[ $reply == GO ]] || exit 1
echo GO >&3 || exit 1
exec 1>>"$log"
# 图形工具缺失或窗口被关闭时，安装仍独立执行。
if command -v zenity >/dev/null; then
  exec 5> >(zenity --progress --pulsate --no-cancel --auto-close --title='正在更新 DeepSeek Harness' --text='正在等待应用退出…' --width=360)
else
  exec 5>/dev/null
  notify-send 'DeepSeek Harness' '正在安装更新，完成后将自动重启' || true
fi
trap '' PIPE
result=''
while read -r message <&4; do
  echo "$message"
  result=$message
  if [[ $message == INSTALL ]]; then echo '# 正在安装新版本，请勿关机…' >&5; fi
done
exec 5>&-
if ! wait "$admin" || [[ $result != DONE ]]; then
  notify_error "${result#ERROR } 更新未完成，安装包已保留。"
  exit 1
fi
rm -f -- "$deb"
trap - PIPE
cd "$HOME" || exit 1
/usr/bin/deepseek-harness </dev/null >/dev/null 2>&1 &
child=$!
sleep 2
if ! kill -0 "$child" 2>/dev/null; then
  notify_error '更新已安装，请从应用菜单手动启动。'
else
  rm -f -- "$log"
  rmdir -- "${deb%/*}" || true
fi
