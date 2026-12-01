import { z } from 'zod';

const turn = z.object({
  requestId: z.string().uuid(),
  revision: z.string().nullable(),
  role: z.enum(['user', 'assistant']),
  text: z.string().trim().min(1),
});

export const playgroundChange = z.discriminatedUnion('action', [
  turn.extend({ action: z.literal('insert'), parentMessageId: z.string().min(1) }).strict(),
  turn.extend({ action: z.literal('correct'), messageId: z.string().min(1) }).strict(),
]);

export type PlaygroundChange = z.infer<typeof playgroundChange>;

export type PlaygroundState = {
  revision: string | null;
  reason?: 'agent_history_locked' | 'assistants_history_locked' | 'conversation_busy';
  covered: string[];
  manual: string[];
  shared: string[];
};

export type PlaygroundFailure =
  | NonNullable<PlaygroundState['reason']>
  | 'compaction_history_locked'
  | 'playground_stale'
  | 'playground_shared';

export type PlaygroundResult = { messageId: string } | { code: PlaygroundFailure } | null;
