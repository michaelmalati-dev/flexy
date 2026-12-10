// "Today" in the company's time zone (QA round 2, Low): the money forms and
// the time screen default their dates to the company's day, as the server
// checks them, not the browser's. A partner in Tokyo at 16:11 UTC on Dec 10
// gets Dec 10 in Chicago, not Dec 11 (which the server would call the future).

let zone: string | null = null;

/** Set once the signed-in login is known (GET /api/me and sign-in return the zone). */
export function setCompanyTimeZone(tz: string | null | undefined): void {
  if (!tz) { zone = null; return; }
  try { new Intl.DateTimeFormat("en-CA", { timeZone: tz }); zone = tz; } catch { zone = null; }
}

/** The day `at` falls on in the company's time zone (the browser's until it is known), as YYYY-MM-DD. */
export function companyDay(at: Date = new Date(), tz: string | null = zone): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz ?? undefined, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** The company's today. */
export const todayIso = () => companyDay();
