import { resolve } from "node:path";

export function resolveInside(root, target) {
  const absolute = resolve(root, target);
  if (!absolute.startsWith(root)) throw new Error("path escapes workspace");
  return absolute;
}
