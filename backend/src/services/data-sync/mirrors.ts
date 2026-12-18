/**
 * Mirrored fields: one real-world fact stored on two tables.
 *
 * A vendor, cash account or owner account has a ledger that carries the same
 * name. Whichever side is edited, the other follows, whichever screen, route,
 * script or assistant made the edit (the change feed calls this for every write,
 * so no route has to remember to).
 *
 * Add a row here when a new table keeps a copy of another table's field.
 * (Frozen snapshots such as an asset's purchase chain are deliberately NOT
 * mirrored: they record what was true at purchase time.)
 */
export interface Mirror {
  /** Prisma model + the field that was edited. */
  model: string;
  field: string;
  /** The ledger link type stored in `ledgers.linkedEntityType`. */
  linkType: 'VENDOR' | 'CASH_ACCOUNT' | 'OWNER_ACCOUNT';
  /** Prisma delegate name of the model (camelCase). */
  delegate: 'vendor' | 'cashAccount' | 'ownerAccount';
}

export const LEDGER_NAME_MIRRORS: Mirror[] = [
  { model: 'Vendor', field: 'name', linkType: 'VENDOR', delegate: 'vendor' },
  { model: 'CashAccount', field: 'name', linkType: 'CASH_ACCOUNT', delegate: 'cashAccount' },
  { model: 'OwnerAccount', field: 'ownerName', linkType: 'OWNER_ACCOUNT', delegate: 'ownerAccount' },
];

export const mirrorForModel = (model: string): Mirror | undefined =>
  LEDGER_NAME_MIRRORS.find((m) => m.model === model);

export const mirrorForLinkType = (linkType: string | null | undefined): Mirror | undefined =>
  LEDGER_NAME_MIRRORS.find((m) => m.linkType === linkType);
