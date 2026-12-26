import "server-only";
import { prisma } from "@/lib/db";
import { todayIct } from "@/lib/ict";
import { parseMachineCsv } from "@/lib/machineCsv";
import { importMachineCsv } from "@/lib/data/machine";
import {
  addDays,
  b1FetchJobs,
  b1Login,
  b2FetchItems,
  b2Login,
  buildBranch1Csv,
  buildBranch2Csv,
} from "@/lib/vendor/washclub";

// A run never catches up more than this many days per branch, so one call
// stays well inside the function time limit; the next run continues.
const MAX_DAYS_PER_RUN = 7;

export interface ExportDayResult {
  branch: 1 | 2;
  date: string;
  status: "imported" | "dry-run" | "failed";
  vendorRows?: number;
  revenue?: number;
  txnCount?: number;
  error?: string;
}

function toDateOnlyUtc(iso: string): Date {
  return new Date(`${iso}T00:00:00.000Z`);
}

/**
 * Days a branch still needs: from the day after its last successful export
 * through yesterday (ICT), oldest first, capped. With no record yet, just
 * yesterday — the old agent already covered earlier days.
 */
async function pendingDays(branch: 1 | 2): Promise<string[]> {
  const yesterday = addDays(todayIct(), -1);
  const state = await prisma.machineExportState.findUnique({ where: { branch } });
  if (!state) return [yesterday];
  const days: string[] = [];
  let d = addDays(state.lastDate.toISOString().slice(0, 10), 1);
  while (d <= yesterday && days.length < MAX_DAYS_PER_RUN) {
    days.push(d);
    d = addDays(d, 1);
  }
  return days;
}

/**
 * Advance the branch's record to `date`, but only when it's the next day in
 * sequence (or there is no record yet) — a one-off manual re-run of an old or
 * later day must not hide a gap from the backfill.
 */
async function markDone(branch: 1 | 2, date: string): Promise<void> {
  const state = await prisma.machineExportState.findUnique({ where: { branch } });
  if (state) {
    const last = state.lastDate.toISOString().slice(0, 10);
    if (addDays(last, 1) !== date) return;
  }
  await prisma.machineExportState.upsert({
    where: { branch },
    create: { branch, lastDate: toDateOnlyUtc(date) },
    update: { lastDate: toDateOnlyUtc(date) },
  });
}

async function exportBranch(
  branch: 1 | 2,
  dates: string[],
  dryRun: boolean,
): Promise<ExportDayResult[]> {
  const results: ExportDayResult[] = [];
  if (dates.length === 0) return results;

  let token: string;
  try {
    token = branch === 1 ? await b1Login() : await b2Login();
  } catch (err) {
    return dates.map((date) => ({
      branch,
      date,
      status: "failed" as const,
      error: err instanceof Error ? err.message : "login failed",
    }));
  }

  for (const date of dates) {
    try {
      const { csv, rows } =
        branch === 1
          ? buildBranch1Csv(await b1FetchJobs(token, date))
          : buildBranch2Csv(await b2FetchItems(token, date));

      if (dryRun) {
        // Run the importer's own parser so a dry run proves the CSV would be
        // read exactly as an upload would — without writing anything.
        const parsed = parseMachineCsv(csv);
        results.push({
          branch,
          date,
          status: "dry-run",
          vendorRows: rows,
          revenue: parsed.totalRevenue,
          txnCount: parsed.totalTxns,
        });
        continue;
      }

      const summary =
        rows > 0
          ? await importMachineCsv(branch, csv)
          : { totalRevenue: 0, totalTxns: 0 }; // closed day: nothing to store
      await markDone(branch, date);
      results.push({
        branch,
        date,
        status: "imported",
        vendorRows: rows,
        revenue: summary.totalRevenue,
        txnCount: summary.totalTxns,
      });
    } catch (err) {
      results.push({
        branch,
        date,
        status: "failed",
        error: err instanceof Error ? err.message : "export failed",
      });
      // Stop this branch here so its record stays contiguous; the next run
      // retries from this day.
      break;
    }
  }
  return results;
}

/**
 * Export from the vendors and import. With `date`, just that ICT day; without,
 * each branch's pending days (normally yesterday only). `dryRun` fetches and
 * builds the CSVs and reports counts, but writes nothing.
 */
export async function runMachineExport(opts: {
  branches: (1 | 2)[];
  date?: string;
  dryRun: boolean;
}): Promise<ExportDayResult[]> {
  const perBranch = await Promise.all(
    opts.branches.map(async (branch) => {
      const dates = opts.date ? [opts.date] : await pendingDays(branch);
      return exportBranch(branch, dates, opts.dryRun);
    }),
  );
  return perBranch.flat();
}
