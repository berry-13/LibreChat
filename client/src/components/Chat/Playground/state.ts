import { atom } from 'jotai';
import type { Draft } from './Editor';

export type PlaygroundSession = {
  conversationId: string;
  editor?: {
    id: string;
    action: 'insert' | 'correct';
    original: Draft;
    draft: Draft;
    requestId: string;
    revision: string | null;
  };
  leaving?: boolean;
  saving?: boolean;
};

/** In-memory only. Route and account transitions release this conversation's editor. */
export const playgroundSession = atom<PlaygroundSession | null>(null);

export function hasUnsavedChanges(editor: PlaygroundSession['editor']): boolean {
  return (
    !!editor &&
    (editor.original.role !== editor.draft.role || editor.original.text !== editor.draft.text)
  );
}

export const exitPlayground = atom(null, (get, set) => {
  const session = get(playgroundSession);
  if (!session || session.saving) return;
  const editor = session.editor;
  if (hasUnsavedChanges(editor)) {
    set(playgroundSession, { ...session, leaving: true });
    return;
  }
  set(playgroundSession, null);
});

export const activePlayground = atom((get) => get(playgroundSession)?.conversationId ?? null);
