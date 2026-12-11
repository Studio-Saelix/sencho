import { apiFetch } from './api';

interface VolumeInventoryRow {
  Name?: unknown;
  isSencho?: unknown;
}

/**
 * The names of the named Docker volumes that belong to the running Sencho
 * instance, read from the node's volume inventory. A stack's file roots list
 * every named volume it declares, including volumes that happen to be Sencho's
 * own (its data volume or recovery repository); the Files view removes those
 * roots so no role is offered a volume the server refuses for everyone.
 */
export async function listSenchoOwnedVolumeNames(): Promise<Set<string>> {
  const res = await apiFetch('/system/volumes');
  if (!res.ok) throw new Error('Failed to read the volume inventory');
  const rows: unknown = await res.json();
  if (!Array.isArray(rows)) throw new Error('Unexpected volume inventory');
  const names = new Set<string>();
  for (const row of rows) {
    if (row === null || typeof row !== 'object') continue;
    const { Name, isSencho } = row as VolumeInventoryRow;
    if (isSencho === true && typeof Name === 'string' && Name !== '') names.add(Name);
  }
  return names;
}
