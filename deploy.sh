#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'EOF'
Usage: deploy.sh [staging|prod|all] [-h|--help]

Deploy Cloudflare Workers (viapost-media-reader -> viapost-media-gateway).

Default (no args): staging only.

Targets:
  staging, -s, --staging   Deploy staging only (Reader -> Gateway)
  prod,    -p, --prod      Deploy prod only (Reader -> Gateway)
  all,     -a, --all       Deploy staging then prod
                           (staging Reader -> Gateway, then prod Reader -> Gateway)
                           Same as passing both "staging prod" (or "prod staging")
  -h, --help               Show this help and exit

Examples:
  ./deploy.sh
  ./deploy.sh staging
  ./deploy.sh -p
  ./deploy.sh all
  ./deploy.sh staging prod

For each environment, viapost-media-reader is deployed before
viapost-media-gateway.
EOF
}

error_exit() {
  echo "Error: $1" >&2
  usage >&2
  exit 1
}

want_staging=false
want_prod=false
want_all=false

if [[ $# -eq 0 ]]; then
  want_staging=true
fi

for arg in "$@"; do
  case "$arg" in
    -h|--help)
      usage
      exit 0
      ;;
    staging|-s|--staging)
      if [[ "$want_all" == true || "$want_staging" == true ]]; then
        error_exit "duplicate or conflicting argument: $arg"
      fi
      want_staging=true
      ;;
    prod|-p|--prod)
      if [[ "$want_all" == true || "$want_prod" == true ]]; then
        error_exit "duplicate or conflicting argument: $arg"
      fi
      want_prod=true
      ;;
    all|-a|--all)
      if [[ "$want_all" == true || "$want_staging" == true || "$want_prod" == true ]]; then
        error_exit "duplicate or conflicting argument: $arg"
      fi
      want_all=true
      ;;
    *)
      error_exit "unknown argument: $arg"
      ;;
  esac
done

if [[ "$want_all" == true ]]; then
  want_staging=true
  want_prod=true
fi

deploy_env() {
  local env="$1"
  local worker
  local dir
  local script_name
  local script_path

  for worker in viapost-media-reader viapost-media-gateway; do
    dir="$ROOT/$worker"
    script_name="deploy-${env}.sh"
    script_path="$dir/$script_name"

    if [[ ! -f "$script_path" ]]; then
      echo "Error: deploy script not found: $script_path" >&2
      exit 1
    fi

    echo "=== Deploying $worker ($env) ==="
    (cd "$dir" && bash "./$script_name")
  done
}

if [[ "$want_staging" == true ]]; then
  deploy_env staging
fi

if [[ "$want_prod" == true ]]; then
  deploy_env prod
fi

echo "=== Deployment completed ==="
