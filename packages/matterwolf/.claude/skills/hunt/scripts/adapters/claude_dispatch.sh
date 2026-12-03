#!/usr/bin/env bash
# Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
# See LICENSE.txt for license information.
#
# Reference HUNT_DISPATCH_CMD for Anthropic Claude CLI.
#   export HUNT_DISPATCH_CMD="/path/to/adapters/claude_dispatch.sh"
#   # hunt.py / dispatch.py invoke: $HUNT_DISPATCH_CMD <request.json>
#
# The command must write the request's response_path (see dispatch.response_path).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
exec python3 "$ROOT/adapters/claude_dispatch.py" "$@"
