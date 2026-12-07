/** Runtimes mark the first label with a suffix. The wire answer keeps the label. */
export function questionRecommendation(firstLabel: string | undefined): {
  recommended?: number[];
} {
  return firstLabel?.endsWith("(Recommended)") ? { recommended: [0] } : {};
}
