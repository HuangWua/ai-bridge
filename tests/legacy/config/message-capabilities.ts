import type { HistoricalConfig as BridgeConfig } from "../config.js";

type WeComMessageConfig = Pick<BridgeConfig["wecom"],
  "proactiveSend" | "taskCards" | "approvalCards" | "completionCards"
>;

export interface MessageCapabilityContext {
  mode?: BridgeConfig["messageDesign"]["mode"];
  combinedStreamCardVerified?: boolean;
}

export interface MessageCapabilityAssessment {
  proactiveSend: boolean;
  taskCardsEffective: boolean;
  approvalCardsEffective: boolean;
  completionCardsEffective: boolean;
  warnings: string[];
}

export function assessMessageCapabilities(
  config: WeComMessageConfig,
  context: MessageCapabilityContext = {},
): MessageCapabilityAssessment {
  const designer = context.mode === "designer-v1";
  const taskCardsEffective = config.taskCards
    && (config.proactiveSend || (designer && context.combinedStreamCardVerified === true));
  const approvalCardsEffective = config.approvalCards && config.proactiveSend;
  const completionCardsEffective = config.completionCards && !config.taskCards && config.proactiveSend;
  const warnings: string[] = [];

  if (config.taskCards && !config.proactiveSend && !(designer && context.combinedStreamCardVerified)) {
    warnings.push(designer
      ? context.combinedStreamCardVerified === undefined
        ? "设计版任务卡片已开启且独立消息发送关闭；运行时仅在有效实机门禁下使用组合卡，否则自动使用纯流式消息。"
        : "设计版任务卡片已开启，但组合流卡片尚未通过有效实机门禁且独立消息发送关闭；新任务将自动使用纯流式消息。"
      : "任务入口卡片已开启，但独立消息发送关闭；任务仍会通过回复流执行，入口卡片不会发送。");
  }
  if (designer && config.taskCards && config.proactiveSend && !context.combinedStreamCardVerified) {
    warnings.push(context.combinedStreamCardVerified === undefined
      ? "设计版将在运行时检查组合流卡片实机门禁；无有效证据时自动使用流式消息加独立任务卡片。"
      : "组合流卡片尚未通过有效实机门禁；新任务将自动使用流式消息加独立任务卡片。");
  }
  if (config.approvalCards && !config.proactiveSend) {
    warnings.push("审批卡片已开启，但独立消息发送关闭；审批仍可通过 /approve、/deny 或 /answer 完成，卡片不会发送。");
  }
  if (config.completionCards && config.taskCards) {
    warnings.push("完成结果卡片仅在任务入口卡片关闭时生效；当前由任务入口卡与终态消息接管，不会单独发送完成结果卡片。");
  } else if (config.completionCards && !config.proactiveSend) {
    warnings.push("完成结果卡片已开启，但独立消息发送关闭；终态文字仍会发送，独立完成卡片不会发送。");
  }

  return {
    proactiveSend: config.proactiveSend,
    taskCardsEffective,
    approvalCardsEffective,
    completionCardsEffective,
    warnings,
  };
}
