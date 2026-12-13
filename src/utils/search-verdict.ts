export interface SearchCompletenessInfo {
  matchCount: number;
  maxResults: number;
  hitCap?: boolean;
  timedOut?: boolean;
  skippedLargeFiles?: number;
  skippedErrors?: number;
  alreadyNotedTruncation?: boolean;
}

/**
 * Formats an honest completeness or cap verdict for search outputs.
 *
 * - On zero matches: distinguishes exhaustive absence (`[complete: 0 matches; exhaustive]`)
 *   from degraded scans (`[degraded: 0 matches; <reasons>]`) so callers know whether
 *   the zero result is terminal or incomplete.
 * - On non-zero matches that hit `maxResults` (including exact `matchCount === maxResults`)
 *   without an existing truncation footer: emits `[capped: reached maxResults=N; more matches may exist]`.
 * - On clean non-capped non-zero matches: returns `null` (zero extra tokens).
 */
export function formatSearchVerdict(info: SearchCompletenessInfo): string | null {
  if (info.matchCount <= 0) {
    const reasons: string[] = [];
    if (info.timedOut) {
      reasons.push("timed out");
    }
    if (info.skippedLargeFiles && info.skippedLargeFiles > 0) {
      reasons.push(`${info.skippedLargeFiles} large file(s) skipped`);
    }
    if (info.skippedErrors && info.skippedErrors > 0) {
      reasons.push(`${info.skippedErrors} unreadable path(s)`);
    }
    if (reasons.length === 0 && info.hitCap) {
      reasons.push("scan cap reached");
    }
    if (reasons.length > 0) {
      return `[degraded: 0 matches; ${reasons.join(", ")}]`;
    }
    return "[complete: 0 matches; exhaustive]";
  }

  const reachedCap =
    info.hitCap === true ||
    (info.maxResults > 0 && info.matchCount >= info.maxResults);
  if (reachedCap && !info.alreadyNotedTruncation) {
    const capLabel = info.maxResults > 0 ? info.maxResults : info.matchCount;
    return `[capped: reached maxResults=${capLabel}; more matches may exist]`;
  }

  return null;
}
