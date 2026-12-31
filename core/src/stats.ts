// Pure numeric helpers.

/** Arithmetic mean of a non-empty list of numbers. */
export function mean(values: readonly number[]): number {
  if (values.length === 0) throw new Error("mean: empty array");
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}
