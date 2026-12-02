-- One FuelDayReport / shift / refuel timestamp per Europe/Kyiv calendar day.
-- Canonical key is YYYY-MM-DDT00:00:00.000Z of that Kyiv date.
-- Audit lines for 02.11, 03.11 and 01.12 are emitted before any merge.
-- Equal kilometres are not a merge key: visit ids and shiftId must agree.

CREATE OR REPLACE FUNCTION fuel_kyiv_ymd(ts timestamptz)
RETURNS date
LANGUAGE sql
STABLE
AS $$
  SELECT (timezone('Europe/Kyiv', ts))::date;
$$;

CREATE OR REPLACE FUNCTION fuel_kyiv_day_key(ts timestamptz)
RETURNS timestamptz
LANGUAGE sql
STABLE
AS $$
  SELECT ((timezone('Europe/Kyiv', ts))::date::text || 'T00:00:00.000Z')::timestamptz;
$$;

CREATE OR REPLACE FUNCTION fuel_visit_ymd(starts_at timestamptz, completed_at timestamptz)
RETURNS date
LANGUAGE sql
STABLE
AS $$
  SELECT CASE
    WHEN starts_at IS NOT NULL THEN fuel_kyiv_ymd(starts_at)
    WHEN completed_at IS NOT NULL THEN fuel_kyiv_ymd(completed_at)
    ELSE NULL
  END;
$$;

CREATE OR REPLACE FUNCTION fuel_visit_key(snapshot jsonb)
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT COALESCE((
    SELECT string_agg(elem->>'id', ',' ORDER BY elem->>'id')
    FROM jsonb_array_elements(COALESCE(snapshot->'visits', '[]'::jsonb)) elem
    WHERE COALESCE(elem->>'id', '') <> ''
  ), '');
$$;

CREATE OR REPLACE FUNCTION fuel_status_rank(status text)
RETURNS integer
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE status
    WHEN 'PAID' THEN 5
    WHEN 'APPROVED' THEN 4
    WHEN 'SUBMITTED' THEN 3
    WHEN 'REJECTED' THEN 2
    WHEN 'DRAFT' THEN 1
    ELSE 0
  END;
$$;

DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT
      r.id,
      r."ownerId",
      r."shiftId",
      r.date,
      r."compensationStatus"::text AS status,
      r."compensationKm",
      r."amountEstimated",
      r."calculationSnapshot"
    FROM "FuelDayReport" r
    WHERE fuel_kyiv_ymd(r.date) IN (DATE '2026-11-02', DATE '2026-11-03', DATE '2026-12-01')
       OR (r.date AT TIME ZONE 'UTC')::date IN (DATE '2026-11-02', DATE '2026-11-03', DATE '2026-12-01')
  LOOP
    RAISE NOTICE 'fuel-day-audit kyiv=% id=% ownerId=% shiftId=% visitIds=% amount=% km=% status=% timestamp=%',
      fuel_kyiv_ymd(rec.date),
      rec.id,
      rec."ownerId",
      COALESCE(rec."shiftId", ''),
      fuel_visit_key(rec."calculationSnapshot"),
      COALESCE(rec."amountEstimated"::text, ''),
      COALESCE(rec."compensationKm"::text, ''),
      rec.status,
      rec.date;
  END LOOP;
END $$;

CREATE TEMP TABLE fuel_ranked ON COMMIT DROP AS
WITH enriched AS (
  SELECT
    r.id,
    r."ownerId",
    r.date,
    r."updatedAt",
    r."shiftId",
    fuel_kyiv_ymd(r.date) AS kyiv,
    fuel_kyiv_day_key(r.date) AS canonical,
    fuel_visit_key(r."calculationSnapshot") AS visit_key,
    fuel_status_rank(r."compensationStatus"::text) AS rank
  FROM "FuelDayReport" r
),
clustered AS (
  SELECT
    e.*,
    CASE
      WHEN (
        SELECT COUNT(DISTINCT e2."shiftId")
        FROM enriched e2
        WHERE e2."ownerId" = e."ownerId"
          AND e2.kyiv = e.kyiv
          AND e2.visit_key = e.visit_key
          AND e2."shiftId" IS NOT NULL
      ) > 1 THEN COALESCE(e."shiftId", e.id)
      ELSE ''
    END AS shift_bucket
  FROM enriched e
)
SELECT
  c.*,
  ROW_NUMBER() OVER (
    PARTITION BY c."ownerId", c.kyiv, c.visit_key, c.shift_bucket
    ORDER BY c.rank DESC,
             CASE WHEN c.date = c.canonical THEN 0 ELSE 1 END,
             c."updatedAt" DESC,
             c.id DESC
  ) AS rn,
  COUNT(*) OVER (
    PARTITION BY c."ownerId", c.kyiv, c.visit_key, c.shift_bucket
  ) AS cluster_n
FROM clustered c;

UPDATE "FuelRefuelEntry" e
SET "fuelDayReportId" = keeper.id,
    date = keeper.date
FROM fuel_ranked loser
JOIN fuel_ranked keeper
  ON keeper."ownerId" = loser."ownerId"
 AND keeper.kyiv = loser.kyiv
 AND keeper.visit_key = loser.visit_key
 AND keeper.shift_bucket = loser.shift_bucket
 AND keeper.rn = 1
 AND keeper.cluster_n > 1
WHERE loser.rn > 1
  AND loser.cluster_n > 1
  AND e."fuelDayReportId" = loser.id;

DELETE FROM "FuelDayReport" r
USING fuel_ranked loser
WHERE r.id = loser.id
  AND loser.rn > 1
  AND loser.cluster_n > 1;

-- Same shift and the same visit set on two dates: drop the extra copy only when the
-- highest-status row is already on the visits' startsAt day. Do not move a paid row.
WITH enriched AS (
  SELECT
    r.id,
    r."ownerId",
    r."shiftId",
    r.date,
    r."updatedAt",
    fuel_kyiv_ymd(r.date) AS kyiv,
    fuel_visit_key(r."calculationSnapshot") AS visit_key,
    fuel_status_rank(r."compensationStatus"::text) AS rank,
    r."compensationStatus"::text AS status
  FROM "FuelDayReport" r
  WHERE r."shiftId" IS NOT NULL
    AND fuel_visit_key(r."calculationSnapshot") <> ''
),
groups AS (
  SELECT "ownerId", "shiftId", visit_key
  FROM enriched
  GROUP BY "ownerId", "shiftId", visit_key
  HAVING COUNT(DISTINCT kyiv) > 1
     AND COUNT(*) FILTER (WHERE status = 'PAID') = 0
),
targets AS (
  SELECT
    g."ownerId",
    g."shiftId",
    g.visit_key,
    (
      SELECT fuel_kyiv_ymd(v."startsAt")
      FROM unnest(string_to_array(g.visit_key, ',')) AS vid(id)
      JOIN "Visit" v ON v.id = vid.id
      WHERE v."startsAt" IS NOT NULL
      GROUP BY fuel_kyiv_ymd(v."startsAt")
      ORDER BY COUNT(*) DESC, fuel_kyiv_ymd(v."startsAt")
      LIMIT 1
    ) AS target_day
  FROM groups g
),
best AS (
  SELECT DISTINCT ON (e."ownerId", e."shiftId", e.visit_key)
    e.id AS keep_id,
    e.kyiv AS keep_kyiv,
    e.date AS keep_date,
    e."ownerId",
    e."shiftId",
    e.visit_key
  FROM enriched e
  JOIN groups g
    ON g."ownerId" = e."ownerId"
   AND g."shiftId" = e."shiftId"
   AND g.visit_key = e.visit_key
  ORDER BY e."ownerId", e."shiftId", e.visit_key, e.rank DESC, e."updatedAt" DESC, e.id DESC
),
drop_rows AS (
  SELECT e.id AS drop_id, b.keep_id, b.keep_date
  FROM enriched e
  JOIN best b
    ON b."ownerId" = e."ownerId"
   AND b."shiftId" = e."shiftId"
   AND b.visit_key = e.visit_key
  JOIN targets t
    ON t."ownerId" = e."ownerId"
   AND t."shiftId" = e."shiftId"
   AND t.visit_key = e.visit_key
  WHERE e.id <> b.keep_id
    AND b.keep_kyiv = t.target_day
)
UPDATE "FuelRefuelEntry" e
SET "fuelDayReportId" = d.keep_id,
    date = d.keep_date
FROM drop_rows d
WHERE e."fuelDayReportId" = d.drop_id;

WITH enriched AS (
  SELECT
    r.id,
    r."ownerId",
    r."shiftId",
    r.date,
    r."updatedAt",
    fuel_kyiv_ymd(r.date) AS kyiv,
    fuel_visit_key(r."calculationSnapshot") AS visit_key,
    fuel_status_rank(r."compensationStatus"::text) AS rank,
    r."compensationStatus"::text AS status
  FROM "FuelDayReport" r
  WHERE r."shiftId" IS NOT NULL
    AND fuel_visit_key(r."calculationSnapshot") <> ''
),
groups AS (
  SELECT "ownerId", "shiftId", visit_key
  FROM enriched
  GROUP BY "ownerId", "shiftId", visit_key
  HAVING COUNT(DISTINCT kyiv) > 1
     AND COUNT(*) FILTER (WHERE status = 'PAID') = 0
),
targets AS (
  SELECT
    g."ownerId",
    g."shiftId",
    g.visit_key,
    (
      SELECT fuel_kyiv_ymd(v."startsAt")
      FROM unnest(string_to_array(g.visit_key, ',')) AS vid(id)
      JOIN "Visit" v ON v.id = vid.id
      WHERE v."startsAt" IS NOT NULL
      GROUP BY fuel_kyiv_ymd(v."startsAt")
      ORDER BY COUNT(*) DESC, fuel_kyiv_ymd(v."startsAt")
      LIMIT 1
    ) AS target_day
  FROM groups g
),
best AS (
  SELECT DISTINCT ON (e."ownerId", e."shiftId", e.visit_key)
    e.id AS keep_id,
    e.kyiv AS keep_kyiv,
    e."ownerId",
    e."shiftId",
    e.visit_key
  FROM enriched e
  JOIN groups g
    ON g."ownerId" = e."ownerId"
   AND g."shiftId" = e."shiftId"
   AND g.visit_key = e.visit_key
  ORDER BY e."ownerId", e."shiftId", e.visit_key, e.rank DESC, e."updatedAt" DESC, e.id DESC
),
drop_rows AS (
  SELECT e.id AS drop_id
  FROM enriched e
  JOIN best b
    ON b."ownerId" = e."ownerId"
   AND b."shiftId" = e."shiftId"
   AND b.visit_key = e.visit_key
  JOIN targets t
    ON t."ownerId" = e."ownerId"
   AND t."shiftId" = e."shiftId"
   AND t.visit_key = e.visit_key
  WHERE e.id <> b.keep_id
    AND b.keep_kyiv = t.target_day
)
DELETE FROM "FuelDayReport" r
USING drop_rows d
WHERE r.id = d.drop_id;

-- 01.12 call day: no field shift, no visit that belongs to the report day,
-- every snapshot visit belongs to another day. Do not pay it. Keep receipts.
UPDATE "FuelDayReport" r
SET
  "compensationKm" = NULL,
  "actualKm" = NULL,
  "litersEstimated" = NULL,
  "amountEstimated" = NULL,
  "calculationSnapshot" = jsonb_set(
    COALESCE(r."calculationSnapshot", '{}'::jsonb),
    '{warnings}',
    (
      SELECT COALESCE(jsonb_agg(to_jsonb(w) ORDER BY w), '[]'::jsonb)
      FROM (
        SELECT DISTINCT elem #>> '{}' AS w
        FROM jsonb_array_elements(
          CASE
            WHEN jsonb_typeof(r."calculationSnapshot"->'warnings') = 'array'
              THEN (r."calculationSnapshot"->'warnings') || '["report_stale"]'::jsonb
            ELSE '["report_stale"]'::jsonb
          END
        ) AS elem
        WHERE jsonb_typeof(elem) = 'string'
      ) deduped
    ),
    true
  )
WHERE r."compensationStatus"::text <> 'PAID'
  AND EXISTS (SELECT 1 FROM "FuelRefuelEntry" e WHERE e."fuelDayReportId" = r.id)
  AND NOT EXISTS (
    SELECT 1 FROM "FieldShift" s
    WHERE s."ownerId" = r."ownerId"
      AND fuel_kyiv_ymd(s.date) = fuel_kyiv_ymd(r.date)
  )
  AND NOT EXISTS (
    SELECT 1 FROM "Visit" v
    WHERE v."ownerId" = r."ownerId"
      AND v.status = 'DONE'
      AND fuel_visit_ymd(v."startsAt", v."completedAt") = fuel_kyiv_ymd(r.date)
  )
  AND fuel_visit_key(r."calculationSnapshot") <> ''
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(COALESCE(r."calculationSnapshot"->'visits', '[]'::jsonb)) elem
    LEFT JOIN "Visit" v ON v.id = elem->>'id'
    WHERE COALESCE(elem->>'id', '') <> ''
      AND (
        v.id IS NULL
        OR fuel_visit_ymd(v."startsAt", v."completedAt") IS NOT DISTINCT FROM fuel_kyiv_ymd(r.date)
        OR fuel_visit_ymd(v."startsAt", v."completedAt") IS NULL
      )
  );

DELETE FROM "FuelDayReport" r
WHERE r."compensationStatus"::text <> 'PAID'
  AND NOT EXISTS (SELECT 1 FROM "FuelRefuelEntry" e WHERE e."fuelDayReportId" = r.id)
  AND NOT EXISTS (
    SELECT 1 FROM "FieldShift" s
    WHERE s."ownerId" = r."ownerId"
      AND fuel_kyiv_ymd(s.date) = fuel_kyiv_ymd(r.date)
  )
  AND NOT EXISTS (
    SELECT 1 FROM "Visit" v
    WHERE v."ownerId" = r."ownerId"
      AND v.status = 'DONE'
      AND fuel_visit_ymd(v."startsAt", v."completedAt") = fuel_kyiv_ymd(r.date)
  )
  AND fuel_visit_key(r."calculationSnapshot") <> ''
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(COALESCE(r."calculationSnapshot"->'visits', '[]'::jsonb)) elem
    LEFT JOIN "Visit" v ON v.id = elem->>'id'
    WHERE COALESCE(elem->>'id', '') <> ''
      AND (
        v.id IS NULL
        OR fuel_visit_ymd(v."startsAt", v."completedAt") IS NOT DISTINCT FROM fuel_kyiv_ymd(r.date)
        OR fuel_visit_ymd(v."startsAt", v."completedAt") IS NULL
      )
  );

DELETE FROM "FuelDayReport" r
WHERE r."compensationStatus"::text = 'DRAFT'
  AND r."compensationKm" IS NULL
  AND r."amountEstimated" IS NULL
  AND COALESCE(r."managerNote", '') = ''
  AND fuel_visit_key(r."calculationSnapshot") = ''
  AND NOT EXISTS (SELECT 1 FROM "FuelRefuelEntry" e WHERE e."fuelDayReportId" = r.id)
  AND NOT EXISTS (
    SELECT 1 FROM "FieldShift" s
    WHERE s."ownerId" = r."ownerId"
      AND fuel_kyiv_ymd(s.date) = fuel_kyiv_ymd(r.date)
  )
  AND NOT EXISTS (
    SELECT 1 FROM "Visit" v
    WHERE v."ownerId" = r."ownerId"
      AND v.status = 'DONE'
      AND fuel_visit_ymd(v."startsAt", v."completedAt") = fuel_kyiv_ymd(r.date)
  );

UPDATE "FuelDayReport" r
SET "calculationSnapshot" = jsonb_set(
  COALESCE(r."calculationSnapshot", '{}'::jsonb),
  '{warnings}',
  (
    SELECT COALESCE(jsonb_agg(to_jsonb(w) ORDER BY w), '[]'::jsonb)
    FROM (
      SELECT DISTINCT elem #>> '{}' AS w
      FROM jsonb_array_elements(
        CASE
          WHEN jsonb_typeof(r."calculationSnapshot"->'warnings') = 'array'
            THEN (r."calculationSnapshot"->'warnings') || '["report_stale"]'::jsonb
          ELSE '["report_stale"]'::jsonb
        END
      ) AS elem
      WHERE jsonb_typeof(elem) = 'string'
    ) deduped
  ),
  true
)
WHERE r."compensationStatus"::text IN ('SUBMITTED', 'APPROVED')
  AND EXISTS (
    SELECT 1
    FROM jsonb_array_elements(COALESCE(r."calculationSnapshot"->'visits', '[]'::jsonb)) elem
    JOIN "Visit" v ON v.id = elem->>'id'
    WHERE fuel_visit_ymd(v."startsAt", v."completedAt") IS DISTINCT FROM fuel_kyiv_ymd(r.date)
  );

UPDATE "FuelDayReport" r
SET date = fuel_kyiv_day_key(r.date)
WHERE r.date IS DISTINCT FROM fuel_kyiv_day_key(r.date)
  AND (
    SELECT COUNT(*)
    FROM "FuelDayReport" o
    WHERE o."ownerId" = r."ownerId"
      AND fuel_kyiv_ymd(o.date) = fuel_kyiv_ymd(r.date)
  ) = 1;

DO $$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT r."ownerId", fuel_kyiv_ymd(r.date) AS kyiv, COUNT(*) AS n
    FROM "FuelDayReport" r
    GROUP BY r."ownerId", fuel_kyiv_ymd(r.date)
    HAVING COUNT(*) > 1
  LOOP
    RAISE NOTICE 'fuel-day-left-unmerged ownerId=% kyiv=% rows=%', rec."ownerId", rec.kyiv, rec.n;
  END LOOP;
END $$;

WITH mapped AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY "ownerId", fuel_kyiv_day_key(date)
      ORDER BY "startedAt" DESC
    ) AS rn
  FROM "FieldShift"
  WHERE status = 'ACTIVE'
)
UPDATE "FieldShift"
SET status = 'ENDED',
    "endedAt" = COALESCE("endedAt", NOW())
WHERE id IN (SELECT id FROM mapped WHERE rn > 1);

UPDATE "FieldShift"
SET date = fuel_kyiv_day_key(date)
WHERE date IS DISTINCT FROM fuel_kyiv_day_key(date);

UPDATE "FuelRefuelEntry" e
SET date = r.date
FROM "FuelDayReport" r
WHERE e."fuelDayReportId" = r.id
  AND e.date IS DISTINCT FROM r.date;

DROP FUNCTION fuel_visit_key(jsonb);
DROP FUNCTION fuel_visit_ymd(timestamptz, timestamptz);
DROP FUNCTION fuel_status_rank(text);
DROP FUNCTION fuel_kyiv_day_key(timestamptz);
DROP FUNCTION fuel_kyiv_ymd(timestamptz);
