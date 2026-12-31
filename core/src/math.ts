// Pure numeric helpers.

/** Clamp a value to the inclusive range [min, max]. Throws if min > max. */
export function clamp(value: number, min: number, max: number): number {
  if (min > max) throw new Error("clamp: min must be <= max");
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
