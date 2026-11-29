/**
 * Queue/run/URI address grammar — owned by `@yrd/queue-core` (ADR-0028, ADR-0036).
 * Re-exported here so existing `@yrd/cli` callers share the one parser with zero duplication.
 */
export {
  SCP_LIKE,
  formatQueueAddress,
  formatStoredQueueAddress,
  formatYrdCopyLink,
  formatYrdUri,
  hasHumanQueueBranch,
  legacyQueueDirectory,
  legacyQueueRoot,
  parseQueueAddress,
  parseRunAddress,
  parseYrdUri,
  queueDirectory,
  queueRoot,
  type LocalQueueAddress,
  type QueueAddress,
  type RemoteQueueAddress,
  type RunAddress,
  type YrdChangeUri,
  type YrdCopyLink,
  type YrdQueueUri,
  type YrdRunUri,
  type YrdUri,
} from "@yrd/queue-core"
