#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 NuewLabs, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
set -euo pipefail
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_dir="$(cd -- "$script_dir/../.." && pwd -P)"
if ! command -v deno >/dev/null 2>&1; then
    printf '%s\n' 'Deno is required. Install Deno, then run this helper again.' >&2
    exit 1
fi

# Resolve symlinks so paths match Deno's scoped permissions.
canonical() {
    local dir
    dir="$(cd -- "$(dirname -- "$1")" && pwd -P)" || {
        printf 'Directory not found for %s\n' "$1" >&2
        exit 2
    }
    printf '%s/%s\n' "$dir" "$(basename -- "$1")"
}

db_path="$repo_dir/tablibrary.db"
import_path=""
seed_path=""
server_args=()
while [ "$#" -gt 0 ]; do
    case "$1" in
        --db | --import | --seed)
            if [ "$#" -lt 2 ]; then
                printf '%s requires a file path.\n' "$1" >&2
                exit 2
            fi
            if [ "$1" = --db ]; then
                db_path="$2"
            elif [ "$1" = --import ]; then
                import_path="$(canonical "$2")"
            else
                seed_path="$(canonical "$2")"
            fi
            shift 2
            ;;
        *)
            server_args+=("$1")
            shift
            ;;
    esac
done
db_path="$(canonical "$db_path")"
db_dir="$(dirname -- "$db_path")"
read_paths="$script_dir,$repo_dir,$db_dir"
if [ -n "$import_path" ]; then
    read_paths="$read_paths,$import_path"
    server_args+=(--import "$import_path")
fi
if [ -n "$seed_path" ]; then
    read_paths="$read_paths,$seed_path"
    server_args+=(--seed "$seed_path")
fi
exec deno run --allow-read="$read_paths" --allow-write="$db_dir" \
    --allow-net=127.0.0.1 "$script_dir/server.js" --db "$db_path" \
    ${server_args[@]+"${server_args[@]}"}
