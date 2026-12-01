import { randomUUID } from 'node:crypto';
import type { PlaygroundChange, PlaygroundResult, PlaygroundState } from 'librechat-data-provider';
import type { ClientSession, Model } from 'mongoose';
import type { IConversation, IMessage, ISharedLink } from '~/types';
import type { PlaygroundScope } from './playground';
import { activeExpirationFilter } from '~/utils/retention';
import { retainSharedParents } from './shareParents';

type Input = {
  scope: PlaygroundScope;
  change: PlaygroundChange;
  tokenCount: number;
  eligibility: PlaygroundState;
};

/** The storage adapter owns the session and commit. All persistence below uses that session. */
export async function writePlayground(
  mongoose: typeof import('mongoose'),
  session: ClientSession,
  { scope, change, tokenCount, eligibility }: Input,
  fence: () => Promise<void>,
): Promise<PlaygroundResult> {
  const Conversation = mongoose.models.Conversation as Model<IConversation>;
  const Message = mongoose.models.Message as Model<IMessage>;
  const Share = mongoose.models.SharedLink as Model<ISharedLink>;
  const conversation = await Conversation.findOne({
    ...scope,
    ...activeExpirationFilter<IConversation>(),
  })
    .select('expiredAt isTemporary endpoint +playgroundReceipt')
    .session(session)
    .lean();
  if (!conversation) return null;
  const target = change.action === 'insert' ? change.parentMessageId : change.messageId;
  const receipt = conversation.playgroundReceipt;
  if (receipt?.requestId === change.requestId) {
    if (
      receipt.action !== change.action ||
      receipt.target !== target ||
      receipt.base !== change.revision
    )
      return { code: 'playground_stale' };
    const committed = await Message.findOne({
      ...scope,
      messageId: receipt.messageId,
      playgroundOrigin: true,
      ...activeExpirationFilter<IMessage>(),
    })
      .select('text isCreatedByUser')
      .session(session)
      .lean();
    return committed?.text === change.text && committed.isCreatedByUser === (change.role === 'user')
      ? { messageId: receipt.messageId }
      : { code: 'playground_stale' };
  }
  if (eligibility.reason) return { code: eligibility.reason };
  if (eligibility.revision !== change.revision) return { code: 'playground_stale' };
  if (eligibility.covered.includes(target)) return { code: 'compaction_history_locked' };
  if (change.action === 'correct' && eligibility.shared.includes(target))
    return { code: 'playground_shared' };
  const existing = await Message.findOne({
    ...scope,
    messageId: target,
    ...activeExpirationFilter<IMessage>(),
  })
    .select('messageId expiredAt endpoint playgroundOrigin')
    .session(session)
    .lean();
  if (!existing || (change.action === 'correct' && !existing.playgroundOrigin)) return null;
  const messageId = change.action === 'insert' ? randomUUID() : target;
  const revision = randomUUID();
  await fence();
  const claimed = await Conversation.updateOne(
    {
      ...scope,
      messageHistoryRevision: change.revision,
      messageDeletionInProgress: null,
    },
    {
      $set: {
        messageHistoryRevision: revision,
        playgroundReceipt: {
          requestId: change.requestId,
          messageId,
          target,
          action: change.action,
          base: change.revision,
        },
      },
      $inc: { agentEventActorEpoch: 1 },
    },
    { session, timestamps: false },
  );
  if (!claimed.matchedCount) return { code: 'playground_stale' };

  const fields = {
    text: change.text,
    sender: change.role === 'user' ? 'User' : 'Assistant',
    isCreatedByUser: change.role === 'user',
    isUserSubmitted: true,
    tokenCount,
  };
  if (change.action === 'correct') {
    const corrected = await Message.findOneAndUpdate(
      { ...scope, messageId, playgroundOrigin: true },
      { $set: fields },
      { session, new: true },
    );
    if (!corrected) throw new Error('Playground correction lost its target');
  } else {
    const children = await Message.find({ ...scope, parentMessageId: target })
      .select('messageId')
      .session(session)
      .lean();
    if (children.length) {
      const byId = new Map(children.map((row) => [String(row._id), row.messageId]));
      const links = await Share.find({
        ...scope,
        messages: { $in: children.map((row) => row._id) },
      })
        .select('messages publicParents')
        .session(session)
        .lean();
      for (const link of links) {
        const edges = (link.messages ?? []).flatMap((id) => {
          const child = byId.get(String(id));
          return child ? [{ messageId: child, parentMessageId: target }] : [];
        });
        await Share.updateOne(
          { ...scope, _id: link._id },
          { $set: { publicParents: retainSharedParents(link.publicParents ?? [], edges) } },
          { session, timestamps: false },
        );
      }
      await Message.updateMany(
        { ...scope, _id: { $in: children.map((row) => row._id) }, parentMessageId: target },
        { $set: { parentMessageId: messageId } },
        { session, timestamps: false },
      );
    }
    const deadlines = [conversation.expiredAt, existing.expiredAt].filter(
      (date): date is Date => date instanceof Date,
    );
    const row = new Message({
      ...scope,
      ...fields,
      messageId,
      parentMessageId: target,
      playgroundOrigin: true,
      endpoint: existing.endpoint ?? conversation.endpoint,
      isTemporary: conversation.isTemporary,
      expiredAt: deadlines.length
        ? new Date(Math.min(...deadlines.map((date) => date.getTime())))
        : undefined,
    });
    await row.save({ session });
    await Conversation.updateOne(
      scope,
      { $addToSet: { messages: row._id } },
      { session, timestamps: false },
    );
  }
  await fence();
  return { messageId };
}
