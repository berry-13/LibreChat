import { useEffect, useRef, useState } from 'react';
import { apiBaseUrl } from 'librechat-data-provider';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Chip, Spinner } from '@librechat/client';
import type { IntegrationAccountView, IntegrationFeature } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  watchIntegrationSignIn,
  useConnectIntegrationMutation,
  useDisconnectIntegrationMutation,
} from '~/data-provider/Integrations';
import { pullRequestSignInSession } from '~/data-provider';
import Initials from '~/components/Nav/Settings/Initials';
import { useLocalize } from '~/hooks';
import Confirm from './Confirm';

type SignInError = 'com_ui_pr_account_connect_error' | 'com_ui_pr_account_popup_blocked';

const STATUS: Record<Exclude<IntegrationAccountView['status'], 'active'>, TranslationKeys> = {
  expired: 'com_ui_integrations_account_expired',
  reconnect: 'com_ui_integrations_account_reconnect_needed',
  missing_permission: 'com_ui_integrations_account_missing_permission',
};

/** How an account is named: its login, as GitHub shows it, else its name or id. */
export const accountName = ({ account }: IntegrationAccountView): string =>
  account.login != null ? `@${account.login}` : (account.name ?? account.id);

/**
 * Starts a GitHub sign-in in a popup opened inside the click, so the browser treats it as user
 * initiated. The popup is sent on from the promise, not from mutate callbacks, so closing Settings
 * before the server answers still sends it on (or explains the failure in it). The watch on the
 * sign-in lives outside the component for the same reason.
 */
export function useIntegrationSignIn() {
  const queryClient = useQueryClient();
  const connect = useConnectIntegrationMutation();
  const [error, setError] = useState<SignInError | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const start = (features: readonly IntegrationFeature[], account?: string) => {
    if (connect.isLoading) return;
    setError(null);
    const popup = window.open('', '_blank');
    if (popup == null) {
      setError('com_ui_pr_account_popup_blocked');
      return;
    }
    popup.opener = null;
    const startedIn = pullRequestSignInSession();
    connect.mutateAsync({ features, ...(account != null ? { account } : {}) }).then(
      (started) => {
        /** Signed out meanwhile, or the popup closed while the server answered: nothing to do. */
        if (startedIn !== pullRequestSignInSession()) {
          popup.close();
          return;
        }
        if (popup.closed) return;
        popup.location.href = started.url;
        watchIntegrationSignIn(queryClient, {
          ...started,
          startedIn,
          events: features.includes('events'),
        });
      },
      () => {
        if (!mounted.current) {
          popup.location.href = `${apiBaseUrl()}/oauth/error?error=connect_failed`;
          return;
        }
        popup.close();
        setError('com_ui_pr_account_connect_error');
      },
    );
  };

  return { start, busy: connect.isLoading, error };
}

/**
 * An account's status, shown only when it is not active, and its actions: Reconnect for one that
 * must sign in again, and Disconnect, which asks first and says what stops.
 */
export function AccountActions({
  account,
  connection,
  signIn,
  features,
}: {
  account: IntegrationAccountView;
  /** The event connection the account backs, whose usage the confirmation counts. */
  connection?: string;
  signIn: ReturnType<typeof useIntegrationSignIn>;
  features: readonly IntegrationFeature[];
}) {
  const localize = useLocalize();
  const disconnect = useDisconnectIntegrationMutation();
  const [confirming, setConfirming] = useState(false);
  const name = accountName(account);
  const status = account.status === 'active' ? null : STATUS[account.status];
  /** Re-consent keeps the account's own features, where the deployment still offers them. */
  const again = features.filter((one) => account.features[one]);
  return (
    <>
      {status != null && <Chip tone="warning">{localize(status)}</Chip>}
      {status != null && again.length > 0 && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={signIn.busy}
          aria-busy={signIn.busy}
          aria-label={localize('com_ui_integrations_account_reconnect_aria', { 0: name })}
          onClick={() => signIn.start(again, account.id)}
        >
          {signIn.busy && <Spinner className="size-4" aria-hidden="true" />}
          {localize('com_ui_integrations_account_reconnect')}
        </Button>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={localize('com_ui_pr_account_disconnect_aria', { 0: name })}
        onClick={() => setConfirming(true)}
      >
        {localize('com_ui_pr_account_disconnect')}
      </Button>
      <Confirm
        open={confirming}
        connection={connection}
        title={localize('com_ui_pr_account_disconnect_title', { 0: name })}
        action={localize('com_ui_pr_account_disconnect')}
        pending={disconnect.isLoading}
        error={disconnect.isError ? localize('com_ui_pr_account_disconnect_error') : undefined}
        onOpenChange={(next) => {
          setConfirming(next);
          disconnect.reset();
        }}
        onConfirm={() => disconnect.mutate(account.id, { onSuccess: () => setConfirming(false) })}
      />
    </>
  );
}

/** An account no event connection is backed by: initials, its name, and its actions. */
export function AccountRow({
  account,
  children,
}: {
  account: IntegrationAccountView;
  children: ReactNode;
}) {
  const name = accountName(account);
  return (
    <li data-testid="integration-account" className="flex min-h-9 items-center gap-3">
      <Initials name={name} />
      <span className="text-text-primary truncate text-sm">{name}</span>
      <span className="ms-auto flex shrink-0 items-center gap-2">{children}</span>
    </li>
  );
}
