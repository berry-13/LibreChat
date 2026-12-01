import { useMemo, useEffect } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { MessagesHostProvider, useMessagesHost } from '@librechat/chat/react';
import { useQuery } from '@tanstack/react-query';
import { dataService, QueryKeys } from 'librechat-data-provider';
import type { MessagesHost } from '@librechat/chat/react';
import type { ReactNode } from 'react';
import { activePlayground, playgroundSession } from './state';
import { useAuthContext } from '~/hooks/AuthContext';
import Gap from './Gap';

export default function Host({
  conversationId,
  children,
}: {
  conversationId?: string;
  children: ReactNode;
}) {
  const parent = useMessagesHost();
  const { user } = useAuthContext();
  const clear = useSetAtom(playgroundSession);
  useEffect(
    () => () => {
      clear((session) => (session?.conversationId === conversationId ? null : session));
    },
    [conversationId, user?.id, clear],
  );
  const active = useAtomValue(activePlayground);
  const { data } = useQuery({
    queryKey: [QueryKeys.playground, conversationId],
    queryFn: () => dataService.getPlayground(conversationId!),
    enabled: !!conversationId && active === conversationId,
    retry: false,
  });
  const host = useMemo<MessagesHost>(() => {
    if (!active || active !== conversationId || !data) return parent;
    return {
      ...parent,
      renderPlaygroundGap: (message) =>
        message.conversationId === active ? (
          <Gap message={message} conversationId={active} state={data} />
        ) : null,
    };
  }, [parent, active, conversationId, data]);
  return <MessagesHostProvider host={host}>{children}</MessagesHostProvider>;
}
