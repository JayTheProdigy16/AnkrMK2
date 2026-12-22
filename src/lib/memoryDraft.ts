/** Keep unsaved notes across workspace switches, out of chat storage and the node's UI snapshot. */
export interface MemoryDraft {
  node: string;
  path: string;
  title: string;
  text: string;
  original?: string;
  line?: number;
}
export const memoryDrafts = new Map<string, MemoryDraft>();
export function originalText(draft: MemoryDraft) {
  return draft.line === undefined ? draft.original ?? '' : draft.original!.split('\n')[draft.line].slice(2);
}
export function discardMemoryDraft(id: string) {
  const draft = memoryDrafts.get(id);
  if (draft && (draft.title || draft.text !== originalText(draft)) && !confirm('Discard unsaved memory changes?')) return false;
  memoryDrafts.delete(id);
  return true;
}
