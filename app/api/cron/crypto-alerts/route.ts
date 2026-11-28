import { timingSafeEqual } from "node:crypto";
import { processCryptoPriceAlerts } from "@/lib/cryptoAlerts";
import { logOperationalError } from "@/lib/operationalErrors";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function isAuthorized(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function GET(request: Request) {
  if (!process.env.CRON_SECRET) {
    return Response.json({ error: "CRON_SECRET is not configured" }, { status: 500 });
  }
  if (!isAuthorized(request)) return new Response("Unauthorized", { status: 401 });

  try {
    const result = await processCryptoPriceAlerts();
    return Response.json(result);
  } catch (error) {
    console.error("crypto alert cron failed:", error instanceof Error ? error.message : "unknown");
    await logOperationalError("crypto.alert.cron", error);
    return Response.json({ error: "Crypto alert processing failed" }, { status: 503 });
  }
}
