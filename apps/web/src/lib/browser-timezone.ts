/** This browser's IANA time zone, "" when it reports none. */
export function browserTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone ?? "";
}
