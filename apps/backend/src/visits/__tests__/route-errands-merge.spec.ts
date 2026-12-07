import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RoutePlansService } from "../route-plans.service";

describe("RoutePlansService mergeFactWaypointsByTime", () => {
  const svc = new RoutePlansService(
    {} as never,
    {} as never,
    {
      loadCompletedErrandsForDay: async () => [],
      loadPlannedErrandsForDay: async () => [],
    } as never,
  );

  it("interleaves visits and errands by completedAt", () => {
    const merge = (svc as unknown as { mergeFactWaypointsByTime: Function })
      .mergeFactWaypointsByTime as (
      visits: Array<{
        coords: { lat: number; lng: number };
        wp: { lat: number; lng: number; visitId?: string | null; label?: string };
        completedAt: Date | null;
      }>,
      errands: Array<{
        id: string;
        label: string;
        lat: number;
        lng: number;
        completedAt: Date;
      }>,
    ) => { points: unknown[]; waypoints: Array<{ visitId?: string | null; errandStopId?: string | null }> };

    const t0 = new Date("2026-12-07T08:00:00.000Z");
    const t1 = new Date("2026-12-07T09:00:00.000Z");
    const t2 = new Date("2026-12-07T10:00:00.000Z");

    const { waypoints } = merge(
      [
        {
          coords: { lat: 50.45, lng: 30.52 },
          wp: { lat: 50.45, lng: 30.52, visitId: "v1", label: "Client A" },
          completedAt: t0,
        },
        {
          coords: { lat: 50.5, lng: 30.6 },
          wp: { lat: 50.5, lng: 30.6, visitId: "v2", label: "Client B" },
          completedAt: t2,
        },
      ],
      [
        {
          id: "e1",
          label: "Post",
          lat: 50.47,
          lng: 30.55,
          completedAt: t1,
        },
      ],
    );

    assert.equal(waypoints.length, 3);
    assert.equal(waypoints[0]!.visitId, "v1");
    assert.equal(waypoints[1]!.errandStopId, "e1");
    assert.equal(waypoints[2]!.visitId, "v2");
  });
});
