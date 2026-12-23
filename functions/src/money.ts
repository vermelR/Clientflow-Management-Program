/* Money.

   Storage is dollars-as-numbers, because that is what the web app reads
   and changing it would break live data (see docs/api-audit.md §9.4).
   Arithmetic is done in integer cents and converted back exactly once,
   so a 25% deposit on $950 is $237.50 and never $237.49999999999997. */

export type Cents = number;

/** Dollars (as stored) → integer cents. Rounds half away from zero. */
export function toCents(dollars: unknown): Cents {
  const n = Number(dollars);
  if (!Number.isFinite(n)) return 0;
  return Math.round(Math.abs(n) * 100) * Math.sign(n);
}

/** Integer cents → dollars, at 2 decimal places, for storage and display. */
export function toDollars(cents: Cents): number {
  return Math.round(cents) / 100;
}

export const addCents = (...parts: Cents[]): Cents =>
  parts.reduce((a, b) => a + Math.round(b), 0);

/** A percentage of an amount, in cents, rounded half away from zero. */
export function percentOfCents(cents: Cents, percent: number): Cents {
  const p = Number(percent);
  if (!Number.isFinite(p)) return 0;
  const raw = (cents * p) / 100;
  return Math.sign(raw) * Math.round(Math.abs(raw));
}

export function formatUsd(cents: Cents): string {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(Math.round(cents));
  return `${sign}$${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
}
