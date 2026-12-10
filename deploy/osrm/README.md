# OSRM routing (Ukraine)

Self-hosted [OSRM](https://project-osrm.org/) provides visit km, duration, map polylines, and GPS track snapping.

Backend code uses **OSRM only** for road geometry (Google Maps key remains for **map tiles / geocoding**, not route distance). Without a reachable OSRM, metrics fall back to haversine (`source: fallback` / «без доріг»).

## Field profile (`car-field.lua`)

Stock Geofabrik/`car.lua` treats `highway=service` / `living_street` as cheap through-traffic, so visit routes often **cut through yards**. CRM ships a fork:

| File | Role |
|------|------|
| `deploy/osrm/profiles/car-field.lua` | Custom car profile: slower service/living_street, stronger `service_penalties`, lower `side_road_multiplier`. Driveways stay reachable (not banned). |
| `build-ukraine-graph.sh` | Default mounts `car-field.lua` into extract |

**Do not** switch `ROUTING_PROFILE` to `foot` — that makes courtyard/footway cuts worse for field cars. Runtime profile name stays **`car`**; the custom behaviour is **baked into the graph** at extract time.

Backend also snaps visit/errand/anchor waypoints via `/nearest` before `/route` (map pins stay on original lat/lng; polyline follows the road). GPS `/match` is unchanged.

## Requirements

- Docker on a **build machine** (16 GB RAM recommended for graph build)
- ~15 GB disk for Ukraine extract + processed graph
- On the CRM host: graph files under **`/opt/crm/osrm-data/`** (or `OSRM_DATA_HOST`)
- Backend env (set by `compose.client.yml`): `OSRM_BASE_URL=http://osrm:5000`, `ROUTING_PROFILE=car`

## Build graph (offline)

```bash
chmod +x deploy/osrm/build-ukraine-graph.sh
./deploy/osrm/build-ukraine-graph.sh
```

Uses `profiles/car-field.lua` by default. Output defaults to `deploy/osrm/data/ukraine.osrm*`.

```bash
OSRM_DATA_DIR=/tmp/osrm-build ./deploy/osrm/build-ukraine-graph.sh
```

**Stock car rollback (rebuild with upstream profile):**

```bash
docker run --rm osrm/osrm-backend:latest cat /opt/car.lua > /tmp/car.lua
OSRM_PROFILE_HOST=/tmp/car.lua OSRM_PROFILE=/opt/car.lua ./deploy/osrm/build-ukraine-graph.sh
```

**Do not** run extract/partition/customize on the production VPS while CRM is under load. **Code deploy alone does not remove courtyard shortcuts** — you must rebuild + rsync the graph.

## Deploy — SUPREX / install bundle (`compose.base` + `compose.client`)

From **0.2.110+**, `compose.client.yml` defines the **`osrm`** service and injects `OSRM_BASE_URL` into **`backend`**.

1. Copy graph files to the server (outside git):

```bash
sudo mkdir -p /opt/crm/osrm-data
rsync -avz deploy/osrm/data/ukraine.osrm* user@your-vps:/opt/crm/osrm-data/
```

Override path with **`OSRM_DATA_HOST`** in `suprex/.env` if needed.

2. Sync compose from the release manifest (or pull agent), then:

```bash
cd /opt/crm
docker compose $(…same -f as composeFiles…) up -d osrm
docker compose … up -d backend   # picks up OSRM_BASE_URL from compose.client.yml
```

3. Smoke test:

```bash
docker compose … exec backend wget -qO- \
  'http://osrm:5000/route/v1/car/30.5234,50.4501;30.5240,50.4510?overview=false'

# Nearest snap (visit pin → road)
docker compose … exec backend wget -qO- \
  'http://osrm:5000/nearest/v1/car/30.5234,50.4501?number=1'
```

Or CRM admin: **`GET /system/routing-health`** (contract unchanged).

### Courtyard smoke (before/after graph)

Pick two pins that previously cut through a yard. Expected after `car-field` + nearest:

- Polyline follows the street (or a short driveway into the pin), not the full courtyard mesh
- `fact_visits` / planned `source` stays `osrm` (not mass fallback)
- Map markers stay on original visit coordinates

## Release checklist

1. Offline: `./deploy/osrm/build-ukraine-graph.sh` with `car-field.lua`
2. `rsync` `ukraine.osrm*` → `/opt/crm/osrm-data/`
3. `docker compose … restart osrm` → routing-health ok
4. Smoke courtyard case + `/nearest`
5. Optional: dry-run then apply DRAFT fuel recalc for the period where `visitRouteKm` looked short vs GPS:

```bash
cd apps/backend
npx ts-node scripts/bulk-recalculate-fuel-range.ts --from=YYYY-MM-01 --to=YYYY-MM-DD --drafts-only
npx ts-node scripts/bulk-recalculate-fuel-range.ts --from=YYYY-MM-01 --to=YYYY-MM-DD --drafts-only --apply
```

Do **not** auto-touch SUBMITTED / APPROVED / PAID.

## Deploy — standalone `docker-compose.prod.yml`

Same graph path; volume name `osrm_data` or bind as documented in that file:

```bash
docker compose -f docker-compose.prod.yml --env-file .env up -d osrm backend
```

## Update OSM data

Every 1–2 weeks (off-hours):

1. Re-run `build-ukraine-graph.sh` on a build machine (keeps `car-field.lua`).
2. `rsync` new `ukraine.osrm*` to the VPS data dir.
3. `docker compose … restart osrm`

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| No `osrm` container / straight lines | Release **&lt; 0.2.110** used only `docker-compose.prod.yml`; upgrade so `compose.client.yml` includes `osrm` + `OSRM_BASE_URL` |
| Still cuts through yards after backend deploy | Graph still stock — rebuild with `car-field.lua`, rsync, restart osrm |
| `No route found` / `NoSegment` | Coordinates outside Ukraine extract; check visit coords |
| Backend `source: fallback` | OSRM down, empty `/data`, or wrong `OSRM_BASE_URL`; `docker logs` on `osrm` |
| High RAM on VPS | Build graph offline; runtime `osrm-routed` uses ~2–4 GB |

## Rollback

1. Rebuild graph with stock `/opt/car.lua` (see above) **or** restore previous `ukraine.osrm*` backup.
2. `rsync` + `restart osrm`.
3. Backend nearest snap can stay — it only helps; courtyard preference is mostly the graph.

Google Maps API key in CRM Settings is still used for **map tiles** and **geocoding** only — not for route distance billing.
