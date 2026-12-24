#!/usr/bin/env bash
# Same checks as the `ci` job in .github/workflows/ci.yml; used by Claude Code hooks.
# Usage: ci.sh [install|quick|full]
set -euo pipefail
MODE="${1:-full}"
cd "$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
case "$MODE" in
  install)
    npm ci
    ;;
  quick)
    npm run typecheck
    ;;
  full)
    npm run typecheck
    npm run build
    npm test
    ;;
  *) echo "usage: $0 [install|quick|full]" >&2; exit 2 ;;
esac
echo "ci.sh $MODE: ok"
