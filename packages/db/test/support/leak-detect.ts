// The one definition of "this result leaked", shared by every test of the leak suite and by the control that
// proves the suite can fail. A leak is a row that belongs to another organization: anything with an
// `organizationId` that is not the asker's. Pure: no database, no data layer.

export interface MaybeOwned {
  id: string;
  organizationId?: string;
}

/** The rows that belong to some organization other than `organizationId`. */
export function foreignRows<T extends MaybeOwned>(rows: readonly T[], organizationId: string): T[] {
  return rows.filter(
    (row) => row.organizationId !== undefined && row.organizationId !== organizationId,
  );
}

/** Throws, naming the foreign rows, when a result holds a row of another organization. */
export function assertOnlyOwnOrganization(
  rows: readonly MaybeOwned[],
  organizationId: string,
): void {
  const foreign = foreignRows(rows, organizationId);
  if (foreign.length > 0) {
    throw new Error(
      `LEAK: ${foreign.length} row(s) of another organization in a result for ${organizationId}: ${foreign.map((row) => row.id).join(", ")}`,
    );
  }
}
