import type { Response } from 'express';
import { playgroundHandler } from './playground';

const state = { revision: null, covered: [], manual: [], shared: [] };
const deps = {
  lease: {
    acquireResourceLock: jest.fn(),
    renewResourceLock: jest.fn(),
    releaseResourceLock: jest.fn(),
  },
  getPlayground: jest.fn().mockResolvedValue(state),
  changePlayground: jest.fn(),
  jobs: { getCleanupBlockingJobIdsForConversations: jest.fn().mockResolvedValue([]) },
  logger: { error: jest.fn() },
};
const response = () => {
  const res = { status: jest.fn(), json: jest.fn(), sendStatus: jest.fn() };
  res.status.mockReturnValue(res);
  return res as unknown as Response;
};
const req = { params: { conversationId: 'conversation' }, user: { id: 'owner' } };

it.each([true, false])(
  'hides the disabled endpoint for write=%s before user data is read',
  async (write) => {
    const res = response();
    await playgroundHandler(write, deps)(req, res);
    expect(res.sendStatus).toHaveBeenCalledWith(404);
    expect(deps.getPlayground).not.toHaveBeenCalled();
    expect(deps.changePlayground).not.toHaveBeenCalled();
  },
);

it('refuses tool and accounting fields before acquiring a lease', async () => {
  const res = response();
  await playgroundHandler(true, deps)(
    {
      ...req,
      config: { interfaceConfig: { playground: true } },
      body: {
        action: 'insert',
        parentMessageId: 'parent',
        role: 'assistant',
        text: 'Manual text',
        requestId: '78ebd2a3-b7cd-45fd-b5b9-ba3ddbd629cc',
        revision: null,
        tool_calls: [],
        tokenCount: 123,
      },
    },
    res,
  );
  expect(res.sendStatus).toHaveBeenCalledWith(400);
  expect(deps.changePlayground).not.toHaveBeenCalled();
});

it('returns a busy reason for a running conversation', async () => {
  deps.jobs.getCleanupBlockingJobIdsForConversations.mockResolvedValueOnce(['job']);
  const res = response();
  await playgroundHandler(false, deps)(
    { ...req, config: { interfaceConfig: { playground: true } } },
    res,
  );
  expect(res.json).toHaveBeenCalledWith({ ...state, reason: 'conversation_busy' });
});
