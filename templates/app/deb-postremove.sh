#!/bin/sh
set -eu
case "$1" in
  remove|purge) update-alternatives --remove deepseek-harness '/opt/${sanitizedProductName}/${executable}' ;;
esac
