export const DIAGNOSTIC_SCHEMA = "local-diagnostics/v1" as const;

export type DiagnosticLevel = "trace" | "debug" | "info" | "warn" | "error" | "fatal";
export type DiagnosticOutcome = "started" | "succeeded" | "failed" | "cancelled" | "timed_out" | "discarded";
export type DiagnosticSource = "bridge" | "control-app" | "wecom-cli" | "bootstrap";

export interface SafeDiagnosticError {
  name: string;
  code?: string;
  message: string;
  fingerprint: string;
}

export interface DiagnosticEvent {
  schema: typeof DIAGNOSTIC_SCHEMA;
  timestamp: string;
  level: DiagnosticLevel;
  service: string;
  component: string;
  event: string;
  operationId?: string;
  stageId?: string;
  phase?: string;
  sessionOperation?: string;
  overlayAttempt?: number;
  configRevision?: number;
  pluginId?: string;
  traceId?: string;
  taskId?: string;
  project?: string;
  durationMs?: number;
  outcome?: DiagnosticOutcome;
  build?: string;
  error?: SafeDiagnosticError;
  [key: string]: unknown;
}

export interface DiagnosticSourceHealth {
  source: DiagnosticSource;
  files: number;
  bytes: number;
  lastEventAt: string | null;
  malformedLines: number;
}

export interface DiagnosticHealth {
  capturedAt: string;
  state: "healthy" | "degraded" | "empty";
  logRoot: string;
  totalBytes: number;
  retentionDays: number;
  maxFileMiB: number;
  maxTotalMiB: number;
  enhancedUntil: string | null;
  sources: DiagnosticSourceHealth[];
  warnings: string[];
}

export interface DiagnosticFinding {
  id: string;
  severity: "high" | "medium" | "low" | "info";
  title: string;
  evidence: string;
  recommendation: string;
  count: number;
  firstAt: string | null;
  lastAt: string | null;
}

export interface DiagnosticAnalysis {
  generatedAt: string;
  windowMinutes: number;
  taskId: string | null;
  eventsRead: number;
  malformedLines: number;
  errors: number;
  warnings: number;
  findings: DiagnosticFinding[];
  summary: string;
}

export interface DiagnosticBundleResult {
  bundleId: string;
  createdAt: string;
  filePath: string;
  sizeBytes: number;
  sha256: string;
  screenshotIncluded: boolean;
  analysis: DiagnosticAnalysis;
}
