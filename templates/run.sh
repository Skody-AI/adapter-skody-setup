#!/bin/sh
set -eu
# The installed executable includes its runtime and owns the host launcher implementation.
cd -- "$(dirname -- "$0")"
exec ./adapter-skody-setup run --instance {{INSTANCE}} --directory "$PWD" "$@"
