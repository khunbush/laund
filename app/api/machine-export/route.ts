import { revalidatePath } from "next/cache";
import { isAuthenticated, secretsMatch } from "@/lib/auth";
import { runMachineExport } from "@/lib/data/machineExport";

// Vendor logins + reports for two branches (and up to a week of catch-up).
export const maxDuration = 300;
export const dynamic = "force-dynamic";

/**
 * Nightly machine-data export, triggered by Vercel Cron (see vercel.json)
 * three times a night: in the 00:00, 03:00 and 06:00 ICT hours (Hobby crons
 * fire anywhere within their UTC hour, and a delivery can be missed). The
 * first run does the work; later ones find nothing pending and return without
 * touching the vendors, or catch up if an earlier one never arrived.
 *
 * Logs in to both branches' vendor systems, builds each missing day's CSV
 * (normally just yesterday) and imports it exactly as an upload to
 * /api/machine-import would. Auth: `Authorization: Bearer ${CRON_SECRET}`,
 * which Vercel Cron sends automatically.
 *
 * Manual runs (same bearer):
 *   ?dryRun=1          fetch + build CSVs, report counts, write nothing.
 *                      Dry runs also accept the passcode cookie, so the owner
 *                      can open the URL in a logged-in browser. Real runs
 *                      don't: a cookie-authed GET could be triggered cross-site.
 *   ?date=YYYY-MM-DD   one ICT day instead of the pending ones
 *   ?branch=1|2        one branch only
 *
 * Must run in sin1: the Branch 2 vendor refuses visitors from outside
 * Southeast Asia (vercel.json `regions`). Never route around that.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const dryRun = ["1", "true"].includes(url.searchParams.get("dryRun") ?? "");

  const cronSecret = process.env.CRON_SECRET;
  const bearer = request.headers.get("authorization");
  const bearerOk =
    !!cronSecret && !!bearer && secretsMatch(bearer, `Bearer ${cronSecret}`);
  const cookieOk = dryRun && (await isAuthenticated());
  if (!bearerOk && !cookieOk) {
    return new Response(
      cronSecret ? "Unauthorized" : "CRON_SECRET not configured",
      { status: cronSecret ? 401 : 503 },
    );
  }

  const date = url.searchParams.get("date") ?? undefined;
  if (date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return Response.json({ error: "date must be YYYY-MM-DD" }, { status: 400 });
  }
  const branchParam = url.searchParams.get("branch");
  let branches: (1 | 2)[] = [1, 2];
  if (branchParam !== null) {
    if (branchParam !== "1" && branchParam !== "2") {
      return Response.json({ error: "branch must be 1 or 2" }, { status: 400 });
    }
    branches = [Number(branchParam) as 1 | 2];
  }

  // Always leave a line, so a run with nothing to do is still visible in the
  // logs (otherwise "did the cron fire?" can't be told from "nothing pending").
  const trigger = request.headers.get("x-vercel-cron-schedule") ?? "manual";
  console.log(
    `machine-export run (${trigger})` +
      (dryRun ? " dry-run" : "") +
      (date ? ` date=${date}` : "") +
      ` branches=${branches.join(",")}`,
  );

  const results = await runMachineExport({ branches, date, dryRun });
  if (results.length === 0) {
    console.log("machine-export nothing pending");
  }

  if (results.some((r) => r.status === "imported")) {
    revalidatePath("/compare");
    revalidatePath("/branches");
    revalidatePath("/"); // Home shows the machine total since the last count
  }
  for (const r of results) {
    // Shows up in Vercel's function logs; carries no secrets.
    console.log(
      `machine-export b${r.branch} ${r.date} ${r.status}` +
        (r.status === "failed"
          ? `: ${r.error}`
          : ` rows=${r.vendorRows} revenue=${r.revenue}`),
    );
  }

  const failed = results.some((r) => r.status === "failed");
  return Response.json({ ok: !failed, dryRun, results }, { status: failed ? 502 : 200 });
}
