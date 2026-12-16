import type { AgentModel, ServiceTier } from "../agents/types.js";
import type { ReasoningEffort } from "./types.js";

export interface ModelSelection {
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
}

export function supportedReasoningEfforts(model: AgentModel): string[] {
  return model.supportedReasoningEfforts.map((option) => option.reasoningEffort);
}

export function findModel(models: AgentModel[], requested: string): AgentModel | null {
  const exact = models.find((model) => model.model === requested || model.id === requested);
  if (exact) return exact;
  const normalized = requested.toLowerCase();
  return models.find((model) => model.model.toLowerCase() === normalized || model.id.toLowerCase() === normalized) ?? null;
}

export function validateModelSelection(models: AgentModel[], selection: ModelSelection): AgentModel | null {
  if (selection.model === null) {
    if (selection.reasoningEffort !== null) {
      throw new Error("指定推理强度时必须同时指定 Codex 模型");
    }
    return null;
  }
  const model = findModel(models, selection.model);
  if (!model || model.hidden) throw new Error(`Codex 模型 ${selection.model} 当前不可用`);
  if (selection.reasoningEffort !== null && !supportedReasoningEfforts(model).includes(selection.reasoningEffort)) {
    throw new Error(`模型 ${model.model} 不支持推理强度 ${selection.reasoningEffort}`);
  }
  return model;
}

export function resolveTurnServiceTier(requested: ServiceTier | null | undefined, model: AgentModel | null): ServiceTier | undefined {
  if (requested === "priority" && (!model || model.hidden || !model.serviceTiers?.some((tier) => tier.id === "priority"))) return "default";
  return requested ?? undefined;
}
