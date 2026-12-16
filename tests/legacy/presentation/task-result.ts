import { LEGACY_RESULT_POLICY_SNAPSHOT, messageDesignDefaults } from "../../../src/storage/task-snapshot.js";
import type { TaskRecord } from "../../../src/domain/types.js";
import { renderFinalDelivery, renderFinalMessage, taskProgress } from "./markdown.js";
import { planRenderedPayloadDelivery, planResultDelivery, resultReasonLabel } from "./result-policy.js";

// Budget the actual outgoing message, including context, filenames and delivery instructions.
export function planTaskResult(task: TaskRecord, result: string, draftNames: string[], symbols: boolean,
  documentAlreadyPlanned = false, fileNotice = "") {
  const profile = task.messageSnapshot?.profile;
  const resultPolicy = profile?.result ?? LEGACY_RESULT_POLICY_SNAPSHOT;
  const frameBudgetBytes = profile?.stream.contentBudgetBytes ?? messageDesignDefaults.stream.contentBudgetBytes;
  const sizeOnly = resultPolicy.routingMode === "size-only-v1";
  const render = (body: string) => renderFinalMessage(taskProgress(task), body, symbols,
    task.messageSnapshot?.mode === "designer-v1" ? profile?.stream ?? null : null);
  const inline = renderFinalDelivery(task.id, result, draftNames, {
    resultAsFile: false, byteBudget: frameBudgetBytes, routingMode: sizeOnly ? "size-only-v1" : "historical",
  }) + (draftNames.length ? fileNotice : "");
  const inlinePayload = render(inline);
  const sizeDecision = sizeOnly ? planRenderedPayloadDelivery(inlinePayload, frameBudgetBytes, documentAlreadyPlanned) : null;
  const historicalPlan = sizeOnly ? null : planResultDelivery(result, resultPolicy, { frameBudgetBytes, documentAlreadyPlanned });
  const resultNeedsFile = sizeDecision?.documentPlanned ?? historicalPlan?.resultAsFile ?? false;
  const chatResult = resultNeedsFile ? renderFinalDelivery(task.id, result, ["result.md", ...draftNames], {
    resultAsFile: true, byteBudget: frameBudgetBytes,
    ...(resultPolicy.routingMode === "size-only-v1"
      ? { routingMode: "size-only-v1" as const, renderedBytes: sizeDecision!.renderedBytes }
      : { routingMode: "historical" as const, summaryMaxBytes: resultPolicy.summaryMaxBytes,
          documentReasons: historicalPlan!.reasons.map(resultReasonLabel) }),
  }) + fileNotice : inline;
  const payload = resultNeedsFile ? render(chatResult) : inlinePayload;
  if (sizeOnly && Buffer.byteLength(payload, "utf8") > frameBudgetBytes) {
    throw new Error("Fixed result document notice exceeds the configured message byte limit");
  }
  return { resultPolicy, frameBudgetBytes, sizeOnly, sizeDecision, historicalPlan, resultNeedsFile, chatResult, payload };
}
