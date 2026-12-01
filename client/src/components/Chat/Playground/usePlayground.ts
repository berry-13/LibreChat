import { useAtomValue, useSetAtom } from 'jotai';
import { useQuery } from '@tanstack/react-query';
import { dataService, QueryKeys } from 'librechat-data-provider';
import { activePlayground, playgroundSession, exitPlayground } from './state';

export function usePlayground(conversationId: string, offered: boolean, open: boolean) {
  const active = useAtomValue(activePlayground) === conversationId;
  const setSession = useSetAtom(playgroundSession);
  const exit = useSetAtom(exitPlayground);
  const { data, isFetching, isError } = useQuery({
    queryKey: [QueryKeys.playground, conversationId],
    queryFn: () => dataService.getPlayground(conversationId),
    enabled: offered && (open || active),
    retry: false,
  });
  return {
    active,
    offered:
      offered &&
      data != null &&
      !isError &&
      (!data.reason || data.reason === 'conversation_busy' || active),
    disabled: !active && (isFetching || !!data?.reason),
    toggle: () => {
      if (active) exit();
      else if (offered && data && !data.reason && !isFetching && !isError)
        setSession({ conversationId });
    },
  };
}
