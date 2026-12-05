import type { EditState } from './editModel';

/** Office edit drafts per workspace. They live outside React so closing the panel keeps them. */
const drafts = new Map<string, EditState>();

export function getDraft(workspaceId: string): EditState | undefined {
  return drafts.get(workspaceId);
}

export function setDraft(workspaceId: string, state: EditState): void {
  drafts.set(workspaceId, state);
}

export function clearDraft(workspaceId: string): void {
  drafts.delete(workspaceId);
}

/** Drops drafts of workspaces that are no longer open (archived or gone). */
export function pruneDrafts(openIds: Iterable<string>): void {
  const open = new Set(openIds);
  for (const id of drafts.keys()) if (!open.has(id)) drafts.delete(id);
}
