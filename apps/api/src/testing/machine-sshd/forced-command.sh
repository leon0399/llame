#!/bin/sh
set -eu

case "${SSH_ORIGINAL_COMMAND-}" in
  'stead-machine attach --print-socket')
    exec /usr/local/bin/stead-machine attach --print-socket
    ;;
  'stead-machine attach --stdio')
    exec /usr/local/bin/stead-machine attach --stdio
    ;;
  *)
    printf '%s\n' 'machine-sshd: refused an unsupported SSH command' >&2
    exit 126
    ;;
esac
