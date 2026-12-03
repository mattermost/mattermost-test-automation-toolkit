#!/usr/bin/env bash
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
# export HUNT_DISPATCH_CMD="/path/to/adapters/openai_dispatch.sh"
set -euo pipefail
ROOT=$(cd "$(dirname "$0")" && pwd)
exec python3 "$ROOT/openai_dispatch.py" "$@"
