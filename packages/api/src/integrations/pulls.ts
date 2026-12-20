import { getTenantId } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { PullRequestUserToken } from '~/pulls/handler';
import type { PullRequestSettings } from '~/pulls/settings';
import type { GetAppConfigOptions } from '~/app/service';
import type { IntegrationService } from './service';
import type { GitHubIntegration } from './settings';
import { resolvePullRequestHost, resolvePullRequestProvider } from '~/pulls/settings';
import { resolveGitHubIntegration } from './settings';

type Env = Readonly<Record<string, string | undefined>>;

/** The integration client pull request lookups of this deployment may use, or null. */
async function clientFor(
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>,
  env: Env,
  settings: PullRequestSettings,
): Promise<GitHubIntegration | null> {
  const provider = resolvePullRequestProvider(settings.provider);
  if (provider !== 'github') return null;
  /** `integrations` is operator configuration: the base config, read without a database query. */
  const tenantId = getTenantId();
  const config = await getAppConfig({
    baseOnly: true,
    skipRuntimeAugmentation: true,
    ...(tenantId != null ? { tenantId } : {}),
  });
  const gh = resolveGitHubIntegration(config?.integrations, env);
  if (gh == null || !gh.features.pulls) return null;
  return resolvePullRequestHost(settings.host, provider) === gh.host ? gh : null;
}

/**
 * The user's token for pull request lookups: their default `pulls` GitHub account when the
 * deployment signs users in to GitHub on the same host, else the pull request sign-in grant
 * (`fallback`), so accounts connected before integrations keep working unchanged. An account
 * that is busy refreshing is an outage (thrown); one that needs reconnecting falls back.
 */
export function createIntegrationPullRequestToken(deps: {
  service: Pick<IntegrationService, 'tokenFor' | 'reject'>;
  getAppConfig: (options: GetAppConfigOptions) => Promise<AppConfig>;
  env: Env;
  fallback?: PullRequestUserToken;
}): PullRequestUserToken {
  const { service, getAppConfig, env, fallback } = deps;
  const read = async (userId: string, settings: PullRequestSettings): Promise<string | null> => {
    const gh = await clientFor(getAppConfig, env, settings);
    if (gh != null) {
      const result = await service.tokenFor(userId, 'pulls', gh);
      if (result.ok) return result.token;
      if (result.error.code === 'pending') {
        throw new Error('The GitHub account is being refreshed');
      }
    }
    return fallback == null ? null : fallback(userId, settings);
  };
  return Object.assign(read, {
    reject: async (userId: string, settings: PullRequestSettings, token: string) => {
      const gh = await clientFor(getAppConfig, env, settings);
      if (gh != null) {
        const result = await service.tokenFor(userId, 'pulls', gh);
        if (result.ok && result.token === token) {
          await service.reject(userId, result.account.id, gh, token);
          return;
        }
      }
      await fallback?.reject?.(userId, settings, token);
    },
  });
}
