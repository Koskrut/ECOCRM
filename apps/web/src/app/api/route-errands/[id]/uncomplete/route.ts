import type { NextRequest } from "next/server";
import { proxyToBackend } from "@/lib/api/proxy.server";

type Ctx = { params: Promise<{ id: string }> };

export async function POST(req: NextRequest, ctx: Ctx) {
  const { id } = await ctx.params;
  return proxyToBackend(req, `route-errands/${encodeURIComponent(id)}/uncomplete`);
}
