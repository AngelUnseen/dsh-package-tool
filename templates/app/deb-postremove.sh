#!/bin/sh
set -eu
case "$1" in
  remove|purge) update-alternatives --remove deepseek-harness '/opt/${sanitizedProductName}/${executable}' ;;
  *) exit 0 ;;
esac
state=/var/lib/deepseek-harness/shortcuts
for record in "$state"/*; do
  [ -f "$record" ] || continue
  name=$(getent passwd "${record##*/}" | cut -d: -f1)
  if [ -n "$name" ]; then
    runuser -u "$name" -- sh -c '
      IFS= read -r digest && IFS= read -r target || exit 0
      case "$target" in /*/"DeepSeek Harness.desktop") ;; *) exit 0 ;; esac
      [ -f "$target" ] && [ ! -L "$target" ] || exit 0
      [ "$(sha256sum < "$target")" = "$digest" ] || exit 0
      rm -f -- "$target"
    ' < "$record" || echo "无法清理 $name 的桌面快捷方式。" >&2
  fi
  rm -f -- "$record"
done
rmdir "$state" /var/lib/deepseek-harness 2>/dev/null || true
