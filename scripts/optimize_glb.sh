#!/usr/bin/env bash
set -euo pipefail

# Optimize Spec 05 .glb assets while strictly preserving Blender Empty nodes
# (`zone_*`, `sock_*`, `port_*`) and the 5 allowed Spec 05 material slots.
#
# Usage:
#   scripts/optimize_glb.sh <input.glb> [output.glb] [--no-ktx2] [--verify]
#   scripts/optimize_glb.sh --all [--no-ktx2] [--verify]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
MODELS_DIR="${REPO_ROOT}/frontend/public/models"

NO_KTX2=0
RUN_VERIFY=0
ALL_MODE=0
POSITIONAL=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-ktx2)
      NO_KTX2=1
      shift
      ;;
    --verify)
      RUN_VERIFY=1
      shift
      ;;
    --all)
      ALL_MODE=1
      shift
      ;;
    -h|--help)
      sed -n '3,10p' "$0"
      exit 0
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

resolve_cli() {
  if command -v gltf-transform >/dev/null 2>&1; then
    CLI_ARGS=(gltf-transform)
    return 0
  fi
  if command -v npx >/dev/null 2>&1; then
    CLI_ARGS=(npx --yes @gltf-transform/cli)
    return 0
  fi
  echo 'error: @gltf-transform/cli (`gltf-transform` or `npx`) is required.' >&2
  exit 1
}

CLI_ARGS=()
resolve_cli

optimize_one() {
  local in_file="$1"
  local out_file="$2"

  if [[ ! -f "${in_file}" ]]; then
    echo "error: input GLB not found: ${in_file}" >&2
    exit 1
  fi

  local tmp_out
  tmp_out="$(mktemp --suffix=.glb)"

  # Never flatten or join nodes/materials: preserves zone_*/sock_*/port_* Empties
  # and the 5 Spec 05 material slots (`fabric_main`, `webbing`, `velcro`,
  # `hardware_polymer`, `non_nir_electronics`).
  local opt_args=(
    optimize
    "${in_file}"
    "${tmp_out}"
    --flatten false
    --join false
    --prune false
    --palette false
    --compress meshopt
  )
  if [[ "${NO_KTX2}" -eq 0 ]]; then
    opt_args+=(--texture-compress ktx2)
  else
    opt_args+=(--texture-compress false)
  fi

  echo "[optimize] ${in_file} -> ${out_file} (meshopt$([[ ${NO_KTX2} -eq 0 ]] && echo '+ktx2' || echo ', --no-ktx2'))"
  if ! "${CLI_ARGS[@]}" "${opt_args[@]}"; then
    rm -f "${tmp_out}"
    exit 1
  fi

  if "${CLI_ARGS[@]}" validate "${tmp_out}"; then
    echo "[validate] OK: ${out_file}"
  else
    rm -f "${tmp_out}"
    echo "error: gltf-transform validate failed for ${out_file}" >&2
    exit 1
  fi

  mkdir -p "$(dirname "${out_file}")"
  mv "${tmp_out}" "${out_file}"
}

if [[ "${ALL_MODE}" -eq 1 ]]; then
  shopt -s nullglob
  glbs=("${MODELS_DIR}"/*.glb)
  shopt -u nullglob
  if [[ ${#glbs[@]} -eq 0 ]]; then
    echo "error: no .glb files found in ${MODELS_DIR}" >&2
    exit 1
  fi
  for glb in "${glbs[@]}"; do
    optimize_one "${glb}" "${glb}"
  done
else
  if [[ ${#POSITIONAL[@]} -lt 1 ]]; then
    echo "usage: $0 <input.glb> [output.glb] [--no-ktx2] [--verify] | --all [--no-ktx2] [--verify]" >&2
    exit 1
  fi
  IN_GLB="${POSITIONAL[0]}"
  OUT_GLB="${POSITIONAL[1]:-${IN_GLB}}"
  optimize_one "${IN_GLB}" "${OUT_GLB}"
fi

if [[ "${RUN_VERIFY}" -eq 1 ]]; then
  echo "[verify] running cargo test -p data-ingest ..."
  (cd "${REPO_ROOT}" && cargo test -p data-ingest)
else
  echo ""
  echo "Next: run 'cargo test -p data-ingest' to verify SSOT empties, material slots, and triangle budgets."
fi
