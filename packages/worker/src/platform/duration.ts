const minute = 60_000;

/** A duration as a person reads it: seconds up to two minutes, then minutes, then hours. */
export function durationText(ms: number): string {
  if (ms < 2 * minute) return `${Math.max(1, Math.round(ms / 1000))} s`;
  const minutes = Math.round(ms / minute);
  if (minutes < 120) return `${minutes} min`;
  return `${Math.round(minutes / 60)} h`;
}
