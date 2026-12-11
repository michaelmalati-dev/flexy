// The numbers behind the kit's pictures (B4 slice 0), kept apart from the
// drawing so they can be tested without a browser.

/** The canvas's avatar colours, one per person, picked by a hash of their id so a person keeps their colour everywhere. */
export const AVATAR_COLOURS = ["#4F46E5", "#7A4FD6", "#0F766E", "#C0562E", "#0F172A", "#3730A3"] as const;

export function avatarColour(seed: string): string {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return AVATAR_COLOURS[h % AVATAR_COLOURS.length]!;
}

/**
 * Initials as the canvas writes them: "Developer 1" is D1, "Michael Malati"
 * is MM (or M with max 1), "support" is S. Never more than max characters.
 */
export function initials(name: string, max = 2): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "?";
  const last = words[words.length - 1]!;
  if (words.length > 1 && /^\d+$/.test(last)) return (words[0]![0]!.toUpperCase() + last).slice(0, Math.max(max, 1 + last.length));
  return words.slice(0, max).map((w) => [...w][0]!.toUpperCase()).join("");
}

export interface SparkGeometry {
  /** "x,y x,y …" for the line. */
  line: string;
  /** The same points closed along the bottom, for the light fill under the line. */
  area: string;
  /** The last point, where the dot goes. */
  end: { x: number; y: number };
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Points for a sparkline in a width x height box, as the canvas draws them:
 * 3 px in from each side, the highest value 5 px from the top and the lowest
 * 4 px from the bottom. A flat series sits in the middle. Non-finite values
 * count as 0; fewer than two values draw a flat line.
 */
export function sparkline(values: readonly number[], width = 96, height = 30): SparkGeometry {
  const vs = values.map((v) => (Number.isFinite(v) ? v : 0));
  const series = vs.length >= 2 ? vs : vs.length === 1 ? [vs[0]!, vs[0]!] : [0, 0];
  const min = Math.min(...series), max = Math.max(...series);
  const left = 3, right = width - 3, top = 5, bottom = height - 4;
  const step = (right - left) / (series.length - 1);
  const pts = series.map((v, i) => ({
    x: r1(left + i * step),
    y: r1(max === min ? (top + bottom) / 2 : bottom - ((v - min) / (max - min)) * (bottom - top)),
  }));
  const line = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const area = `${pts[0]!.x.toFixed(1)},${height} ${line} ${pts[pts.length - 1]!.x.toFixed(1)},${height}`;
  return { line, area, end: pts[pts.length - 1]! };
}

/** A share between 0 and 1, from a value against a whole; nothing over nothing is 0. */
export function share(value: number, whole: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(whole) || whole <= 0) return 0;
  return Math.min(1, Math.max(0, value / whole));
}

/** The stroke dash for a ring of radius r showing a share: the drawn length and the whole circle. */
export function ringDash(fraction: number, r: number): { drawn: number; circumference: number } {
  const circumference = 2 * Math.PI * r;
  return { drawn: r1(share(fraction, 1) * circumference), circumference: r1(circumference) };
}

/** Bar heights in a chart of the given plot height, tallest bar filling it; negative values count as 0. */
export function barHeights(values: readonly number[], plotHeight: number): number[] {
  const vs = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const max = Math.max(0, ...vs);
  return vs.map((v) => (max === 0 ? 0 : r1((v / max) * plotHeight)));
}

/** A role as the shell and lists show it: the build's own role names (Michael, Dec 11, decision 2), capitalised. */
export function roleLabel(role: string): string {
  const words = role.replace("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * A money axis for a chart (B4 slice 6): from zero, or below it when a value
 * is negative, up past the highest value, in four or five even steps of 1, 2,
 * 2.5 or 5 times a power of ten. Values and ticks are in cents.
 */
export function cashAxis(values: readonly number[]): { lo: number; hi: number; ticks: number[] } {
  const max = Math.max(0, ...values), min = Math.min(0, ...values);
  const span = Math.max(100, max - min);
  const rough = span / 4;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= rough)!;
  const lo = Math.floor(min / step) * step, hi = Math.max(lo + step, Math.ceil(max / step) * step);
  const ticks: number[] = [];
  for (let t = lo; t <= hi + step / 2; t += step) ticks.push(Math.round(t));
  return { lo, hi, ticks };
}
