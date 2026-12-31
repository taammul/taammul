export function cacheHitRate({ inputTokens, cacheReadTokens, cacheWriteTokens }) {
  const total = inputTokens + cacheReadTokens;
  if (total <= 0) return 0;
  return cacheReadTokens / total;
}
