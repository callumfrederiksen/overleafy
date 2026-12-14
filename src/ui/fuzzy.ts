/**
 * Small fuzzy matcher for the palette: every query character must appear in
 * order. Matches at word starts, path segment starts and consecutive runs
 * score higher; shorter targets win ties.
 */
export interface FuzzyMatch {
  score: number;
  /** Indices of matched characters, for highlighting. */
  positions: number[];
}

export function fuzzy(query: string, target: string): FuzzyMatch | null {
  const q = query.toLowerCase().replace(/\s+/g, "");
  if (!q) return { score: 0, positions: [] };
  const t = target.toLowerCase();
  const positions: number[] = [];
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return null;
    const boundary = found === 0 || /[\s/._:-]/.test(t[found - 1]) || (target[found] !== t[found] && target[found - 1] === t[found - 1]);
    score += 1;
    if (found === prev + 1) score += 3;
    if (boundary) score += 4;
    positions.push(found);
    prev = found;
    ti = found + 1;
  }
  score -= target.length * 0.02;
  // A match in the file name beats one in the folder path.
  const slash = target.lastIndexOf("/");
  if (positions[0] > slash) score += 2;
  return { score, positions };
}
