#!/usr/bin/env bash
set -euo pipefail

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    POPDAM_MCP_URL="$1" POPDAM_MCP_SECRET_REF="$2" exec pwsh -NoProfile -NonInteractive -Command '
      $ErrorActionPreference = "Stop"
      & (Join-Path $env:USERPROFILE ".config\ai-devops\mcp-remote-launch.cmd") $env:POPDAM_MCP_URL $env:POPDAM_MCP_SECRET_REF
      exit $LASTEXITCODE
    '
    ;;
  *)
    exec "${AI_DEVOPS_CONFIG:-$HOME/.config/ai-devops}/mcp-remote-launch.sh" "$@"
    ;;
esac
