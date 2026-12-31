// Pure numeric helpers.

/** Clamp `value` to the inclusive range [`min`, `max`]. Throws if `min > max`. */
export function clamp(value: number, min: number, max: number): number {
  if (min > max) throw new Error(`clamp: min (${min}) > max (${max})`);
  return Math.min(Math.max(value, min), max);
}
