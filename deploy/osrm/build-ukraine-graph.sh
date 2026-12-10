#!/usr/bin/env bash
# Build OSRM MLD graph for Ukraine (OpenStreetMap) with CRM field car profile.
# Run offline — peak RAM ~8–12 GB during customize. Do not run on production CRM host during business hours.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="${OSRM_DATA_DIR:-${SCRIPT_DIR}/data}"
PBF_URL="${OSRM_PBF_URL:-https://download.geofabrik.de/europe/ukraine-latest.osm.pbf}"
PBF_NAME="ukraine-latest.osm.pbf"
IMAGE="${OSRM_IMAGE:-osrm/osrm-backend:latest}"

# Default: custom field profile (courtyard penalties). Override with OSRM_PROFILE=/opt/car.lua for stock.
PROFILE_HOST="${OSRM_PROFILE_HOST:-${SCRIPT_DIR}/profiles/car-field.lua}"
PROFILE_IN_CONTAINER="${OSRM_PROFILE:-/opt/car-field.lua}"

mkdir -p "${OUT_DIR}"

if [[ ! -f "${PROFILE_HOST}" ]]; then
  echo "ERROR: profile not found: ${PROFILE_HOST}" >&2
  echo "Set OSRM_PROFILE_HOST or restore deploy/osrm/profiles/car-field.lua" >&2
  exit 1
fi

if [[ ! -f "${OUT_DIR}/${PBF_NAME}" ]]; then
  echo "Downloading ${PBF_URL} ..."
  curl -fL "${PBF_URL}" -o "${OUT_DIR}/${PBF_NAME}"
fi

echo "Using profile host=${PROFILE_HOST} → container ${PROFILE_IN_CONTAINER}"
echo "Extracting ..."
docker run --rm -t \
  -v "${OUT_DIR}:/data" \
  -v "${PROFILE_HOST}:${PROFILE_IN_CONTAINER}:ro" \
  "${IMAGE}" \
  osrm-extract -p "${PROFILE_IN_CONTAINER}" "/data/${PBF_NAME}" -o /data/ukraine.osrm

echo "Partitioning (MLD) ..."
docker run --rm -t -v "${OUT_DIR}:/data" "${IMAGE}" \
  osrm-partition /data/ukraine.osrm

echo "Customizing ..."
docker run --rm -t -v "${OUT_DIR}:/data" "${IMAGE}" \
  osrm-customize /data/ukraine.osrm

echo "Done. Graph files in ${OUT_DIR}:"
ls -lh "${OUT_DIR}"/ukraine.osrm* 2>/dev/null || ls -lh "${OUT_DIR}"

echo ""
echo "Deploy to VPS:"
echo "  rsync -avz ${OUT_DIR}/ukraine.osrm* user@vps:/opt/crm/osrm-data/"
echo "  docker compose … restart osrm"
echo ""
echo "Rollback to stock car.lua graph:"
echo "  OSRM_PROFILE_HOST=…  # or extract stock from image:"
echo "  docker run --rm ${IMAGE} cat /opt/car.lua > /tmp/car.lua"
echo "  OSRM_PROFILE_HOST=/tmp/car.lua OSRM_PROFILE=/opt/car.lua ./deploy/osrm/build-ukraine-graph.sh"
