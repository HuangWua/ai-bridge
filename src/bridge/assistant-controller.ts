import type { AttachmentService } from "../attachments/service.js";
import type { ChannelRuntimePort, InboundChannelEvent } from "../channels/types.js";
import type { MaintenanceAdmissionGate } from "../runtime/maintenance.js";
import type { MemberSupport } from "../tasks/member-support.js";

// The only inbound subscription in the service. No project controller or
// approval callback is registered, including when private chat is disabled.
export class AssistantController {
  private unsubscribe?: () => void;
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly channel: ChannelRuntimePort,
    private readonly botId: string, private readonly installation: string,
    private readonly attachments: AttachmentService, private readonly gate: MaintenanceAdmissionGate,
    private readonly assistant: MemberSupport | undefined) {}

  start() {
    if (this.unsubscribe) return;
    this.assistant?.start(this.botId);
    this.unsubscribe = this.channel.onInbound(event => this.accept(event));
  }

  private async accept(event: InboundChannelEvent) {
    const { identity: id } = event;
    if (!this.unsubscribe || !this.assistant || event.kind !== "message"
      || id.installationId !== this.installation || id.channelAccountId !== this.botId
      || id.channelKind !== this.channel.kind || id.conversation.kind !== "direct"
      || !id.senderIdentityId || id.conversation.id !== id.senderIdentityId) return;
    const sender = id.senderIdentityId;
    const previous = this.tails.get(sender) ?? Promise.resolve();
    const handle = this.gate.run(async () => {
      await previous.catch(() => undefined);
      if (this.unsubscribe) await this.assistant!.handle(event, this.attachments);
    });
    this.tails.set(sender, handle);
    try { await handle; }
    finally { if (this.tails.get(sender) === handle) this.tails.delete(sender); }
  }

  stop() {
    this.unsubscribe?.();
    delete this.unsubscribe;
    this.attachments.stop();
  }

  async drain() {
    await Promise.allSettled(this.tails.values());
    await this.assistant?.stop();
  }
}
