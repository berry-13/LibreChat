import { coveredByCompaction, isAssistantsEndpoint } from 'librechat-data-provider';
import type { PlaygroundChange, PlaygroundResult, PlaygroundState } from 'librechat-data-provider';
import type { Model } from 'mongoose';
import type { IConversation, IMessage, ISharedLink } from '~/types';
import { activeExpirationFilter } from '~/utils/retention';
import { startPlaygroundRepair } from './playgroundRepair';
import { playgroundHistory } from './playgroundHistory';
import { writePlayground } from './playgroundChange';
import { applySharedParents } from './shareParents';
import { getMessagesUpToTarget } from './share';
import logger from '~/config/winston';

export type PlaygroundScope = { user: string; conversationId: string };

export interface PlaygroundMethods {
  startPlaygroundRecovery(): () => Promise<void>;
  readPlaygroundHistory: ReturnType<typeof playgroundHistory>['read'];
  readPlaygroundMessage: ReturnType<typeof playgroundHistory>['readMessage'];
  changePlayground(
    scope: PlaygroundScope,
    change: PlaygroundChange,
    tokenCount: number,
    fence: () => Promise<void>,
  ): Promise<PlaygroundResult>;
  getPlayground(scope: PlaygroundScope): Promise<PlaygroundState | null>;
}

export function createPlaygroundMethods(mongoose: typeof import('mongoose')): PlaygroundMethods {
  function storage() {
    return playgroundHistory(mongoose.models.Conversation, mongoose.models.Message);
  }
  async function getPlayground(scope: PlaygroundScope): Promise<PlaygroundState | null> {
    const Conversation = mongoose.models.Conversation as Model<IConversation>;
    const Message = mongoose.models.Message as Model<IMessage>;
    const Share = mongoose.models.SharedLink as Model<ISharedLink>;
    const conversation = await Conversation.findOne({
      ...scope,
      ...activeExpirationFilter<IConversation>(),
    })
      .select(
        'endpoint endpointType messageHistoryRevision agentEventActor agentEventActorSuspension subagentThread +messageDeletionInProgress',
      )
      .lean();
    if (!conversation) return null;
    const state: PlaygroundState = {
      revision: conversation.messageHistoryRevision ?? null,
      covered: [],
      manual: [],
      shared: [],
    };
    if (isAssistantsEndpoint(conversation.endpointType ?? conversation.endpoint)) {
      return { ...state, reason: 'assistants_history_locked' };
    }
    const suspension = conversation.agentEventActorSuspension?.status;
    if (
      conversation.subagentThread ||
      conversation.agentEventActor?.checkpoint ||
      conversation.agentEventActor?.summary ||
      (suspension && ['pending', 'claimed', 'pending_owned', 'claimed_owned'].includes(suspension))
    ) {
      return { ...state, reason: 'agent_history_locked' };
    }
    if (conversation.messageDeletionInProgress) return { ...state, reason: 'conversation_busy' };
    const rows = await Message.find({ ...scope, ...activeExpirationFilter<IMessage>() })
      .select('messageId parentMessageId playgroundOrigin endpoint summary')
      .lean();
    if (rows.some((row) => isAssistantsEndpoint(row.endpoint)))
      return { ...state, reason: 'assistants_history_locked' };
    const summaries = await Message.find({
      ...scope,
      ...activeExpirationFilter<IMessage>(),
      'content.type': 'summary',
    })
      .select('messageId parentMessageId content')
      .lean();
    state.covered = [...coveredByCompaction([...rows, ...summaries])];
    const manual = rows.filter((row) => row.playgroundOrigin === true);
    state.manual = manual.map((row) => row.messageId);
    if (!manual.length) return state;
    const shares = await Share.find({
      ...scope,
      messages: { $in: manual.map((row) => row._id) },
      ...activeExpirationFilter<ISharedLink>(),
    })
      .select('messages targetMessageId fixedMessageSet publicParents')
      .lean();
    const byId = new Map(rows.map((row) => [String(row._id), row]));
    const shared = new Set<string>();
    for (const link of shares) {
      const published = applySharedParents(
        (link.messages ?? []).flatMap((id) => {
          const row = byId.get(String(id));
          return row ? [row] : [];
        }),
        link.publicParents,
      );
      const visible =
        link.targetMessageId && !link.fixedMessageSet
          ? getMessagesUpToTarget(published, link.targetMessageId)
          : published;
      for (const row of visible) if (row.playgroundOrigin) shared.add(row.messageId);
    }
    return { ...state, shared: [...shared] };
  }
  return {
    getPlayground,
    readPlaygroundHistory: (scope, load) => storage().read(scope, load),
    readPlaygroundMessage: (identity, load) => storage().readMessage(identity, load),
    startPlaygroundRecovery: () =>
      startPlaygroundRepair(storage(), () => {
        logger.error('[playground] Could not repair pending conversation history');
      }),
    changePlayground: (scope, change, tokenCount, fence) =>
      writePlayground(mongoose, scope, change, tokenCount, () => getPlayground(scope), fence),
  };
}
