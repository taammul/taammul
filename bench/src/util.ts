export const delay = (ms = 1): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitUntil(cond: () => boolean, what: string, timeoutMs = 1500): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${what}`);
    await delay(1);
  }
}

export function parseJsonl<T>(text: string): T[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as T);
}
