import { QueryKeys, dataService } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  TIntegrationConnectStart,
  TIntegrationDisconnect,
  IntegrationFeature,
  AdminConnections,
  TIntegrationList,
} from 'librechat-data-provider';
import type { QueryClient } from '@tanstack/react-query';
import { pullRequestSignInSession, watchOAuthSettlements } from '../PullRequest/signIn';
import { refreshConnections } from '../Events';

/** The caller's own provider accounts and the providers this deployment signs in with. */
export function useIntegrationsQuery(enabled = true) {
  return useQuery<TIntegrationList>([QueryKeys.integrations], () => dataService.getIntegrations(), {
    enabled,
    retry: false,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}

export type ConnectRequest = { features: readonly IntegrationFeature[]; account?: string };

export function useConnectIntegrationMutation() {
  return useMutation<TIntegrationConnectStart, unknown, ConnectRequest>((request) =>
    dataService.connectIntegration('github', request),
  );
}

/**
 * Everything an account change can make stale: the accounts, the pull request sign-in a linked
 * account shares its grant with, the pull requests looked up with it, and event connections.
 */
function refreshAccounts(queryClient: QueryClient) {
  void queryClient.invalidateQueries([QueryKeys.integrations]);
  void queryClient.invalidateQueries([QueryKeys.pullRequestConnection]);
  void queryClient
    .cancelQueries([QueryKeys.conversationPullRequest])
    .then(() => queryClient.invalidateQueries([QueryKeys.conversationPullRequest]));
  refreshConnections(queryClient);
}

/** Disconnecting also ends the event connections the account backed, on the server. */
export function useDisconnectIntegrationMutation() {
  const queryClient = useQueryClient();
  return useMutation<TIntegrationDisconnect, unknown, string>(
    (id) => dataService.disconnectIntegration(id),
    { onSettled: () => refreshAccounts(queryClient) },
  );
}

/**
 * Backs an event connection with every account that serves events and has none yet. Adding one
 * the server already holds answers that one, so this is safe to repeat.
 */
async function linkEvents(queryClient: QueryClient): Promise<void> {
  const [list, setup] = await Promise.all([
    queryClient.fetchQuery<TIntegrationList>([QueryKeys.integrations], () =>
      dataService.getIntegrations(),
    ),
    queryClient.fetchQuery<AdminConnections>([QueryKeys.agentEventSetupConnections], () =>
      dataService.getAgentEventSetupConnections(),
    ),
  ]);
  const backed = new Set(setup.connections.map((one) => one.integration));
  const open = list.accounts.filter(
    (one) => one.features.events && one.status === 'active' && !backed.has(one.id),
  );
  await Promise.all(
    open.map((one) => dataService.createAgentEventTokenConnection({ integration: one.id })),
  );
  if (open.length > 0) refreshConnections(queryClient);
}

/** One sign-in watched per app: starting another replaces the first. */
const watches = new Map<QueryClient, () => void>();

/**
 * Watches a sign-in started from this window, outside any component so closing Settings mid-flow
 * still finishes it. The landing page announces how the flow settled; an announcement naming this
 * flow, either way, reads the accounts again and ends the watch, and a success with `events` backs
 * an event connection with the account. Without one (a popup closed early, no BroadcastChannel),
 * regaining focus reads them again until the flow expires. A watch from a session that has since
 * ended does nothing.
 */
export function watchIntegrationSignIn(
  queryClient: QueryClient,
  {
    flowId,
    expiresInSeconds,
    startedIn,
    events,
  }: TIntegrationConnectStart & { startedIn: number; events: boolean },
): () => void {
  if (startedIn !== pullRequestSignInSession()) {
    return () => undefined;
  }
  watches.get(queryClient)?.();
  const current = () => startedIn === pullRequestSignInSession();
  const onFocus = () => {
    if (current()) void queryClient.invalidateQueries([QueryKeys.integrations]);
  };
  const stopSettlements = watchOAuthSettlements((settlement) => {
    if (settlement.flowId !== flowId) return;
    stop();
    if (!current()) return;
    /** A read sent before the callback stored the account must not answer last. */
    void queryClient.cancelQueries([QueryKeys.integrations]).then(async () => {
      refreshAccounts(queryClient);
      if (settlement.outcome === 'succeeded' && events) {
        await linkEvents(queryClient).catch(() => undefined);
      }
    });
  });
  const expiry = setTimeout(() => stop(), expiresInSeconds * 1000);
  function stop() {
    clearTimeout(expiry);
    window.removeEventListener('focus', onFocus);
    stopSettlements();
    if (watches.get(queryClient) === stop) {
      watches.delete(queryClient);
    }
  }
  watches.set(queryClient, stop);
  window.addEventListener('focus', onFocus);
  return stop;
}
