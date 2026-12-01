import { createStore } from 'jotai';
import { playgroundSession, exitPlayground } from './state';

describe('leaving a conversation playground', () => {
  it('resumes normal mode immediately when the editor has no changes', () => {
    const store = createStore();
    store.set(playgroundSession, { conversationId: 'first' });
    store.set(exitPlayground);
    expect(store.get(playgroundSession)).toBeNull();
  });

  it('keeps unsaved role changes until the owner confirms exit', () => {
    const store = createStore();
    store.set(playgroundSession, {
      conversationId: 'first',
      editor: {
        id: 'm',
        action: 'insert',
        requestId: 'r',
        revision: null,
        original: { role: 'user', text: '' },
        draft: { role: 'assistant', text: '' },
      },
    });
    store.set(exitPlayground);
    expect(store.get(playgroundSession)).toMatchObject({
      leaving: true,
      editor: { draft: { role: 'assistant' } },
    });
  });

  it('keeps an in-flight save attached to its conversation', () => {
    const store = createStore();
    store.set(playgroundSession, { conversationId: 'first', saving: true });
    store.set(exitPlayground);
    expect(store.get(playgroundSession)).toEqual({ conversationId: 'first', saving: true });
  });
});
