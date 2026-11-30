export { NexusClient } from './client';
export type { CallOptions, KeyType, SnapshotChange } from './client';
export type { HaltReason } from './halt';
export type {
  NexusConfig,
  SyncResponse,
  ConfigEntry,
  SecretEntry,
  FlagEntry,
  StreamStatus,
} from './types';

export {
  NexusError,
  NexusConfigError,
  NexusInitError,
  NexusUnauthorizedError,
  NexusNotFoundError,
  NexusPublicKeyError,
  NexusSecretNotFoundError,
  NexusBillingError,
  NexusServiceKindMismatchError,
  NexusWIFNotConfiguredError,
  NexusWIFTokenExchangeFailedError,
  NexusSessionExpiredError,
  NexusQuarantinedError,
  NexusAbAddonNotAvailableError,
  NexusApiError,
  NexusEnvironmentDisabledError,
  NexusServiceLockedError,
  NexusTenantDeletedError,
  NexusRateLimitedError,
  NexusResponseMalformedError,
  NexusResponseTooLargeError,
  NexusTimeoutError,
  NexusClientClosedError,
} from './errors';

export type { SyncError } from './sync-errors';
export type { StreamObserver } from './observer';
export {
  NOOP_STREAM_OBSERVER,
  FALLBACK_REASON_MAX_ERRORS,
  FALLBACK_REASON_RATE_LIMITED,
  FALLBACK_REASON_ENVIRONMENT_DISABLED,
  FALLBACK_REASON_SERVICE_LOCKED,
} from './observer';

export type { NexusLogger, NexusLogFields } from './logger';
export { NOOP_LOGGER, LOG_FIELD_COMPONENT, LOG_STARTUP_ENV, DEBUG_SECTION } from './logger';

export type {
  WIFConfig,
  WIFProvider,
  WIFProviderReported,
  WIFCredential,
  SessionSourceFunc,
  TokenSourceFunc,
  ExchangeContext,
  ExchangeCredential,
  ExchangePayloadFunc,
} from './wif';
export {
  WIF_PROVIDERS,
  WIFProviderKubernetes,
  WIFProviderAWS,
  // eslint-disable-next-line @typescript-eslint/no-deprecated -- the constant stays exported for compatibility; the deprecation belongs on the name a consumer writes
  WIFProviderAWSIAM,
  WIFProviderGCP,
  WIFProviderAzure,
  WIFProviderDeveloper,
  WIFProviderAuto,
} from './wif';

export type { IssuedSession } from './session';
