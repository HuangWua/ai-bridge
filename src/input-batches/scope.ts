import { sha256 } from "../utils/ids.js";
import type { InputBatchScope } from "./types.js";

/**
 * Stable storage/locking key for the frozen Input Batch isolation boundary.
 * Authorization must continue to compare every independent scope field.
 */
export function inputBatchScopeKeyHash(scope: InputBatchScope): string {
  return sha256([
    scope.installationId,
    scope.channelAccountId,
    scope.conversationScopeId,
    scope.senderIdentityId,
    scope.projectAlias,
    scope.bridgeSessionId,
  ].join("\u001f"));
}
