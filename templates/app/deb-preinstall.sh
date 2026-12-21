#!/bin/sh
set -eu
case "$1" in install|upgrade) ;; *) exit 0 ;; esac
for path in /proc/[0-9]*/exe; do
  exe=$(readlink "$path" 2>/dev/null) || continue
  case "$exe" in
    '/opt/DeepSeek Harness/DeepSeek Harness'|'/opt/DeepSeek Harness/dsh-offline-app'|*/'DeepSeek Harness/deepseek-harness')
      echo 'DeepSeek Harness 正在运行，请从托盘退出程序后重新安装。' >&2
      exit 2 ;;
  esac
done
