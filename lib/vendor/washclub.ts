// Clients for the two branches' washclub vendor systems, plus builders that
// turn their API responses into the exact CSV formats lib/machineCsv.ts
// already parses (the same files the old export agent uploaded).
//
// The two branches run DIFFERENT vendor APIs — never mix them up:
//  Branch 1 "washclub"    -> washclub.honey.co.th,   English CSV, UTC times
//  Branch 2 "washclub v2" -> washclubv2.honey.co.th, Thai CSV, Thai times
//
// Credentials come only from env vars (B1_USERNAME / B1_PASSWORD,
// B2_IDENTIFIER / B2_PASSWORD). Never log tokens, credentials or login
// response bodies.

const B1_BASE = "https://washclub.honey.co.th";
const B1_STATION = "000038";
const B2_BASE = "https://washclubv2.honey.co.th";
const B2_BRANCH_ID = 7;
// รายวัน ("daily"), URL-encoded exactly as the vendor expects.
const B2_MODE = "%E0%B8%A3%E0%B8%B2%E0%B8%A2%E0%B8%A7%E0%B8%B1%E0%B8%99";
const B2_PAGE_LIMIT = 500;
const B2_MAX_PAGES = 20;

const REQUEST_TIMEOUT_MS = 30_000;
const ICT_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export class VendorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VendorError";
  }
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new VendorError(`${name} is not set`);
  return v;
}

/** YYYY-MM-DD shifted by `days`. */
export function addDays(iso: string, days: number): string {
  return new Date(new Date(`${iso}T00:00:00Z`).getTime() + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/**
 * fetch with a timeout, retried once on a network error or 5xx. Error
 * messages carry the status and (for non-login calls) a short snippet of the
 * body — never request bodies or headers.
 */
async function vendorFetch(
  label: string,
  url: string,
  init: RequestInit,
  { quietBody = false } = {},
): Promise<unknown> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    let resp: Response;
    try {
      resp = await fetch(url, {
        ...init,
        redirect: "follow",
        cache: "no-store",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      lastErr = new VendorError(
        `${label}: network error (${err instanceof Error ? err.name : "unknown"})`,
      );
      continue;
    }
    if (resp.status >= 500 && attempt === 0) {
      lastErr = new VendorError(`${label}: HTTP ${resp.status}`);
      continue;
    }
    const text = await resp.text();
    if (!resp.ok) {
      const snippet = quietBody ? "" : ` — ${text.slice(0, 200)}`;
      throw new VendorError(`${label}: HTTP ${resp.status}${snippet}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new VendorError(
        `${label}: response was not JSON${quietBody ? "" : ` — ${text.slice(0, 200)}`}`,
      );
    }
  }
  throw lastErr;
}

/** Pull a token out of the common login response shapes. */
function extractToken(body: unknown, label: string): string {
  const b = body as Record<string, unknown> | null;
  const data = (b?.data ?? null) as Record<string, unknown> | null;
  const candidates = [
    b?.token,
    b?.accessToken,
    b?.access_token,
    data?.token,
    data?.accessToken,
    data?.access_token,
  ];
  const token = candidates.find((c) => typeof c === "string" && c.length > 0);
  if (typeof token !== "string") {
    throw new VendorError(`${label}: login succeeded but no token was found`);
  }
  return token;
}

// ---------------------------------------------------------------- Branch 1

export interface B1Job {
  job_id?: unknown;
  job_coin?: unknown;
  job_startat?: unknown;
  job_endat?: unknown;
  job_machineId?: unknown;
  job_status?: unknown;
}

export async function b1Login(): Promise<string> {
  const body = await vendorFetch(
    "Branch 1 login",
    `${B1_BASE}/api/auth/login`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        username: requireEnv("B1_USERNAME"),
        password: requireEnv("B1_PASSWORD"),
      }),
    },
    { quietBody: true },
  );
  return extractToken(body, "Branch 1 login");
}

/**
 * All jobs whose start falls on the ICT day `date`. The vendor's own date
 * filter may be UTC- or ICT-based, so ask for the day before as well and
 * filter by ICT start date here — the CSV must hold exactly one day, because
 * the importer upserts every day it sees.
 */
export async function b1FetchJobs(token: string, date: string): Promise<B1Job[]> {
  const body = (await vendorFetch(
    "Branch 1 report",
    `${B1_BASE}/api/report/machineJob`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        station: B1_STATION,
        startDate: addDays(date, -1),
        endDate: date,
      }),
    },
  )) as { data?: unknown };
  if (!Array.isArray(body?.data)) {
    throw new VendorError("Branch 1 report: response has no data list");
  }
  return (body.data as B1Job[]).filter((j) => {
    const start = utcToIct(j.job_startat);
    return start !== null && start.toISOString().slice(0, 10) === date;
  });
}

/** UTC ISO string -> Date whose UTC getters read ICT wall-clock. */
function utcToIct(raw: unknown): Date | null {
  if (typeof raw !== "string" || !raw) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(d.getTime() + ICT_OFFSET_MS);
}

/** M/D/YYYY, no leading zeros. */
function b1Date(d: Date): string {
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`;
}

/** h:mm:ss AM/PM, no leading zero on the hour. */
function b1Time(d: Date): string {
  const h24 = d.getUTCHours();
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${h12}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${h24 < 12 ? "AM" : "PM"}`;
}

/** Jobs -> `No,startDate,startTime,endDate,endTime,Amount` CSV (ICT times). */
export function buildBranch1Csv(jobs: B1Job[]): { csv: string; rows: number } {
  const rows = jobs
    .map((j) => ({ start: utcToIct(j.job_startat), end: utcToIct(j.job_endat), coin: Number(j.job_coin) }))
    .filter((r): r is { start: Date; end: Date | null; coin: number } =>
      r.start !== null && Number.isFinite(r.coin),
    )
    .sort((a, b) => a.start.getTime() - b.start.getTime());
  const lines = ["No,startDate,startTime,endDate,endTime,Amount"];
  rows.forEach((r, i) => {
    lines.push(
      [
        i + 1,
        b1Date(r.start),
        b1Time(r.start),
        r.end ? b1Date(r.end) : "",
        r.end ? b1Time(r.end) : "",
        Math.round(r.coin),
      ].join(","),
    );
  });
  return { csv: lines.join("\n") + "\n", rows: rows.length };
}

// ---------------------------------------------------------------- Branch 2

export interface B2Item {
  id?: unknown;
  timestamp?: unknown;
  type?: unknown;
  performer?: unknown;
  status?: unknown;
  amount?: unknown;
  paymentType?: unknown;
}

export async function b2Login(): Promise<string> {
  const body = await vendorFetch(
    "Branch 2 login",
    `${B2_BASE}/api/auth/v1/login`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        identifier: requireEnv("B2_IDENTIFIER"),
        password: requireEnv("B2_PASSWORD"),
      }),
    },
    { quietBody: true },
  );
  return extractToken(body, "Branch 2 login");
}

/** All of the day's report items (paged), kept only if stamped with `date`. */
export async function b2FetchItems(token: string, date: string): Promise<B2Item[]> {
  const all: B2Item[] = [];
  for (let page = 1; page <= B2_MAX_PAGES; page++) {
    const url =
      `${B2_BASE}/api/branch/v1/${B2_BRANCH_ID}/report/transactions` +
      `?mode=${B2_MODE}&date=${date}&page=${page}&limit=${B2_PAGE_LIMIT}`;
    const body = (await vendorFetch(`Branch 2 report page ${page}`, url, {
      method: "GET",
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
    })) as { data?: { reportItems?: unknown } };
    const items = body?.data?.reportItems;
    if (!Array.isArray(items)) {
      throw new VendorError("Branch 2 report: response has no reportItems list");
    }
    all.push(...(items as B2Item[]));
    if (items.length < B2_PAGE_LIMIT) break;
    if (page === B2_MAX_PAGES) {
      throw new VendorError(
        `Branch 2 report: more than ${B2_MAX_PAGES * B2_PAGE_LIMIT} items — refusing a partial day`,
      );
    }
  }
  // Timestamps look like "26/12/2569 14:30" (Thai time, Buddhist year).
  const [y, m, d] = date.split("-").map(Number);
  return all.filter((it) => {
    const match = String(it.timestamp ?? "").match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!match) return false;
    let year = Number(match[3]);
    if (year > 2500) year -= 543;
    return Number(match[1]) === d && Number(match[2]) === m && year === y;
  });
}

/** Commas would split a cell in the simple CSV parser; newlines a row. */
function b2Cell(v: unknown): string {
  return String(v ?? "").replace(/[,\r\n]+/g, " ").trim();
}

/** Items -> the Thai branch-2 CSV, all statuses kept (the importer filters). */
export function buildBranch2Csv(items: B2Item[]): { csv: string; rows: number } {
  const lines = ["เลขอ้างอิง,เวลาที่ทำรายการ,ประเภทงาน,เครื่อง/พนักงาน,สถานะ,ยอดชำระ,ชำระด้วย"];
  for (const it of items) {
    lines.push(
      [it.id, it.timestamp, it.type, it.performer, it.status, it.amount, it.paymentType]
        .map(b2Cell)
        .join(","),
    );
  }
  return { csv: lines.join("\n") + "\n", rows: items.length };
}
