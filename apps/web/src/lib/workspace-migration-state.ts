import type {
  WorkspaceMigration,
  WorkspaceMigrationState,
  WorkspaceMigrationSummary,
} from "@bd777/foundry-protocol";

/** Which readings of a workspace move are current and whether it is still under way. */

const endedStates: readonly WorkspaceMigrationState[] = [
  "complete",
  "canceled",
  "failed",
];

/** The move is still under way (not complete, canceled or failed). */
export function migrationActive(
  migration?: Pick<WorkspaceMigrationSummary, "state">,
): boolean {
  return !!migration && !endedStates.includes(migration.state);
}

/** Whether `next` is a newer reading of the same move than `held`. */
export function newerMigration(
  held: WorkspaceMigration | undefined,
  next: WorkspaceMigration,
): boolean {
  if (!held || held.id !== next.id) return true;
  return next.updatedAt >= held.updatedAt;
}
