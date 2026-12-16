import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import type { BridgeConfig } from "../config/schema.js";
import { diagnosticError } from "./error.js";

const LEVEL_PRIORITY = new Map([
  ["silent", 100],
  ["fatal", 60],
  ["error", 50],
  ["warn", 40],
  ["info", 30],
  ["debug", 20],
  ["trace", 10],
]);

export class EnhancedDiagnosticsWatcher {
  private readonly markerPath: string;
  private timer: NodeJS.Timeout | null = null;
  private enhanced = false;

  constructor(private readonly config: BridgeConfig, private readonly logger: Logger) {
    this.markerPath = path.join(config.stateDir, "diagnostics", "enhanced.json");
  }

  start(): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), 5_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.enhanced) this.logger.level = this.config.logging.level;
    this.enhanced = false;
  }

  private async refresh(): Promise<void> {
    try {
      const content = await readFile(this.markerPath, "utf8");
      const marker = JSON.parse(content) as { until?: unknown };
      const active = typeof marker.until === "string" && Number.isFinite(Date.parse(marker.until)) && Date.parse(marker.until) > Date.now();
      this.apply(active, typeof marker.until === "string" ? marker.until : null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.apply(false, null);
        return;
      }
      this.logger.warn({ event: "diagnostics.enhanced.read_failed", error: diagnosticError(error) }, "Unable to read enhanced diagnostics marker");
    }
  }

  private apply(active: boolean, until: string | null): void {
    if (active === this.enhanced) return;
    this.enhanced = active;
    if (active) {
      const basePriority = LEVEL_PRIORITY.get(this.config.logging.level) ?? 30;
      if (basePriority > (LEVEL_PRIORITY.get("debug") ?? 20)) this.logger.level = "debug";
      this.logger.info({ event: "diagnostics.enhanced.started", outcome: "started", until }, "Enhanced local diagnostics enabled");
    } else {
      this.logger.info({ event: "diagnostics.enhanced.stopped", outcome: "succeeded" }, "Enhanced local diagnostics disabled");
      this.logger.level = this.config.logging.level;
    }
  }
}
