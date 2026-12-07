-- Personal non-client route points + day errand stops (fuel geometry without Visit KPI inflation).

CREATE TYPE "RouteErrandKind" AS ENUM ('POINT', 'HOME');

CREATE TABLE "UserRoutePoint" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "addressText" TEXT,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "radiusM" INTEGER NOT NULL DEFAULT 100,
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "UserRoutePoint_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "UserRoutePointAddressHistory" (
    "id" TEXT NOT NULL,
    "routePointId" TEXT NOT NULL,
    "fromAddressText" TEXT,
    "fromLat" DOUBLE PRECISION NOT NULL,
    "fromLng" DOUBLE PRECISION NOT NULL,
    "toAddressText" TEXT,
    "toLat" DOUBLE PRECISION NOT NULL,
    "toLng" DOUBLE PRECISION NOT NULL,
    "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changedById" TEXT,

    CONSTRAINT "UserRoutePointAddressHistory_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RouteErrandStop" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "date" TIMESTAMP(3) NOT NULL,
    "kind" "RouteErrandKind" NOT NULL,
    "routePointId" TEXT,
    "label" TEXT NOT NULL,
    "addressText" TEXT,
    "lat" DOUBLE PRECISION NOT NULL,
    "lng" DOUBLE PRECISION NOT NULL,
    "radiusM" INTEGER NOT NULL DEFAULT 100,
    "position" INTEGER NOT NULL DEFAULT 0,
    "completedAt" TIMESTAMP(3),
    "completeGpsVerification" "VisitGpsVerification",
    "completeGpsLat" DOUBLE PRECISION,
    "completeGpsLng" DOUBLE PRECISION,
    "completeGpsAccuracyM" DOUBLE PRECISION,
    "completeDistanceToPlannedM" DOUBLE PRECISION,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RouteErrandStop_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "UserRoutePoint_ownerId_archivedAt_idx" ON "UserRoutePoint"("ownerId", "archivedAt");
CREATE INDEX "UserRoutePointAddressHistory_routePointId_changedAt_idx" ON "UserRoutePointAddressHistory"("routePointId", "changedAt");
CREATE INDEX "RouteErrandStop_ownerId_date_idx" ON "RouteErrandStop"("ownerId", "date");
CREATE INDEX "RouteErrandStop_routePointId_idx" ON "RouteErrandStop"("routePointId");
CREATE INDEX "RouteErrandStop_ownerId_date_completedAt_idx" ON "RouteErrandStop"("ownerId", "date", "completedAt");

ALTER TABLE "UserRoutePoint" ADD CONSTRAINT "UserRoutePoint_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserRoutePointAddressHistory" ADD CONSTRAINT "UserRoutePointAddressHistory_routePointId_fkey" FOREIGN KEY ("routePointId") REFERENCES "UserRoutePoint"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserRoutePointAddressHistory" ADD CONSTRAINT "UserRoutePointAddressHistory_changedById_fkey" FOREIGN KEY ("changedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "RouteErrandStop" ADD CONSTRAINT "RouteErrandStop_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RouteErrandStop" ADD CONSTRAINT "RouteErrandStop_routePointId_fkey" FOREIGN KEY ("routePointId") REFERENCES "UserRoutePoint"("id") ON DELETE SET NULL ON UPDATE CASCADE;
