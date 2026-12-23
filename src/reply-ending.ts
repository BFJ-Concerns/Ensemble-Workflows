/** The finish reasons opencode and zcode share for a reply stopped at a limit or by a filter. */
const CUT_SHORT = new Set<unknown>(["length", "content-filter"]);

/**
 * Whether a model's reply was stopped before the model finished it, by the
 * finish reason opencode and zcode record for the reply. A reason that names
 * no cause (`unknown`, `other`, or none) does not show that it was.
 */
export function replyCutShort(finish: unknown): boolean {
  return CUT_SHORT.has(finish);
}
