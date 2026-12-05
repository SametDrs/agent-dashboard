import type { OfficeLayout } from '@shared/types';
import type { EditState } from './editModel';

/** Office edit drafts per workspace. They live outside React so closing the panel keeps them. */
const drafts = new Map<string, EditState>();
/** The stored layout (null: no row or corrupt) each draft started from, to spot a change made elsewhere. */
const bases = new Map<string, OfficeLayout | null>();

export function getDraft(workspaceId: string): EditState | undefined {
  return drafts.get(workspaceId);
}

/** Sets the draft; `base` records the stored layout it starts from and is kept when left out. */
export function setDraft(workspaceId: string, state: EditState, base?: OfficeLayout | null): void {
  drafts.set(workspaceId, state);
  if (base !== undefined) bases.set(workspaceId, base);
}

export function getDraftBase(workspaceId: string): OfficeLayout | null | undefined {
  return bases.get(workspaceId);
}

export function clearDraft(workspaceId: string): void {
  drafts.delete(workspaceId);
  bases.delete(workspaceId);
}

/** Drops drafts of workspaces that are no longer open (archived or gone). */
export function pruneDrafts(openIds: Iterable<string>): void {
  const open = new Set(openIds);
  for (const id of drafts.keys()) if (!open.has(id)) clearDraft(id);
}

/** Workspaces with a save in flight. Kept here so closing the panel or switching floors cannot unlock the draft. */
const saving = new Set<string>();
const savingListeners = new Set<() => void>();

export function isSaving(workspaceId: string): boolean {
  return saving.has(workspaceId);
}

export function setSaving(workspaceId: string, on: boolean): void {
  if (on) saving.add(workspaceId);
  else saving.delete(workspaceId);
  for (const listener of [...savingListeners]) listener();
}

/** Calls `listener` whenever any save starts or ends; returns the unsubscribe. */
export function subscribeSaving(listener: () => void): () => void {
  savingListeners.add(listener);
  return () => { savingListeners.delete(listener); };
}
