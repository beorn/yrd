/**
 * Queue/run/URI address grammar — owned by `@yrd/queue-core` (ADR-0028, ADR-0036).
 * Re-exported here so existing `@yrd/cli` callers share the one parser with zero duplication.
 */
import { formatStoredQueueAddress } from "@yrd/queue-core"

/** A queue's name as a page shows it: a GitHub repository without its host, any other address in full (#47653). */
export function shownQueueAddress(key: string): string {
  return formatStoredQueueAddress(key).replace(/^github\.com\//u, "")
}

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
