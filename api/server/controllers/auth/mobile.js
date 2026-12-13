const passport = require('passport');
const { CacheKeys } = require('librechat-data-provider');
const { createMobileAuth, shouldUseSecureCookie } = require('@librechat/api');
const { checkBan } = require('~/server/middleware');
const { getAppConfig } = require('~/server/services/Config');
const { getUserById } = require('~/models');
const getLogStores = require('~/cache/getLogStores');
const { issueOAuthTokens } = require('./oauth');

module.exports = createMobileAuth({
  env: process.env,
  getAppConfig,
  getUserById,
  checkBan,
  issueOAuthTokens,
  shouldUseSecureCookie,
  hasStrategy: (provider) => Boolean(passport._strategy(provider)),
  getCache: () => getLogStores(CacheKeys.MOBILE_OAUTH_EXCHANGE),
});
