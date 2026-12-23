import type { AttachmentKind } from "../../src/lib/types";
import { zeroizeBytes } from "./crypto-bridge";
import type { PwaVault } from "./vault";

export type OutboxStatus = "queued" | "sending" | "delivered" | "failed";

export interface OutboxItemRecord {
  client_id: string;
  conversation_id: string;
  text: string | null;
  attachment_file_name: string | null;
  attachment_mime_type: string | null;
  attachment_kind: AttachmentKind | null;
  reply_to_message_id: string | null;
  reply_quote_text: string | null;
  attachment_is_spoiler: boolean;
  status: Exclude<OutboxStatus, "delivered">;
  error_message: string | null;
  created_at: string;
}

export interface OutboxEnqueueInput {
  client_id?: string;
  conversation_id: string;
  text?: string | null;
  attachment_file_name?: string | null;
  attachment_mime_type?: string | null;
  attachment_kind?: AttachmentKind | null;
  attachment_bytes?: Uint8Array | null;
  reply_to_message_id?: string | null;
  reply_quote_text?: string | null;
  attachment_is_spoiler?: boolean;
}

export interface OutboxFlushResult {
  delivered: string[];
  failed: Array<{ client_id: string; error: string }>;
}

export interface WorkerOutboxOptions {
  send: (item: OutboxItemRecord, attachmentBytes?: Uint8Array) => Promise<unknown>;
  onStatusChange?: (item: OutboxItemRecord, status: OutboxStatus) => void;
}

function makeClientId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `outbox-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

export class WorkerOutbox {
  private readonly vault: PwaVault;
  private readonly opts: WorkerOutboxOptions;
  private readonly inMemoryPayloads = new Map<string, Uint8Array>();

  constructor(vault: PwaVault, opts: WorkerOutboxOptions) {
    this.vault = vault;
    this.opts = opts;
  }

  async list(): Promise<OutboxItemRecord[]> {
    const sess = await this.vault.loadSession();
    if (!sess) return [];
    return (sess.outbox_items as unknown as OutboxItemRecord[]) ?? [];
  }

  private async saveItems(items: OutboxItemRecord[]): Promise<void> {
    const sess = await this.vault.loadSession();
    if (!sess) throw new Error("NOT_AUTHENTICATED");
    await this.vault.saveSession({
      ...sess,
      outbox_items: items as unknown as Record<string, unknown>[],
    });
  }

  private toRecord(input: OutboxEnqueueInput): OutboxItemRecord {
    const clientId = input.client_id ?? makeClientId();
    if (input.attachment_bytes && input.attachment_bytes.byteLength > 0) {
      this.inMemoryPayloads.set(clientId, new Uint8Array(input.attachment_bytes));
    }
    return {
      client_id: clientId,
      conversation_id: input.conversation_id,
      text: input.text ?? null,
      attachment_file_name: input.attachment_file_name ?? null,
      attachment_mime_type: input.attachment_mime_type ?? null,
      attachment_kind: input.attachment_kind ?? null,
      reply_to_message_id: input.reply_to_message_id ?? null,
      reply_quote_text: input.reply_quote_text ?? null,
      attachment_is_spoiler: input.attachment_is_spoiler ?? false,
      status: "queued",
      error_message: null,
      created_at: new Date().toISOString(),
    };
  }

  async enqueue(input: OutboxEnqueueInput): Promise<OutboxItemRecord> {
    const [item] = await this.enqueueBatch([input]);
    return item;
  }

  async enqueueBatch(inputs: OutboxEnqueueInput[]): Promise<OutboxItemRecord[]> {
    const existing = await this.list();
    const created = inputs.map((input) => this.toRecord(input));
    await this.saveItems([...existing, ...created]);
    for (const item of created) {
      this.opts.onStatusChange?.(item, "queued");
    }
    return created;
  }

  private async sendSingle(item: OutboxItemRecord): Promise<void> {
    const items = await this.list();
    const idx = items.findIndex((i) => i.client_id === item.client_id);
    if (idx === -1) return;

    const sendingItem: OutboxItemRecord = {
      ...items[idx],
      status: "sending",
      error_message: null,
    };
    items[idx] = sendingItem;
    await this.saveItems(items);
    this.opts.onStatusChange?.(sendingItem, "sending");

    try {
      await this.opts.send(sendingItem, this.inMemoryPayloads.get(item.client_id));
      const payload = this.inMemoryPayloads.get(item.client_id);
      if (payload) {
        zeroizeBytes(payload);
        this.inMemoryPayloads.delete(item.client_id);
      }
      const after = (await this.list()).filter((i) => i.client_id !== item.client_id);
      await this.saveItems(after);
      this.opts.onStatusChange?.(sendingItem, "delivered");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to send message";
      const failedItem: OutboxItemRecord = {
        ...sendingItem,
        status: "failed",
        error_message: message,
      };
      const current = await this.list();
      const fIdx = current.findIndex((i) => i.client_id === item.client_id);
      if (fIdx !== -1) {
        current[fIdx] = failedItem;
        await this.saveItems(current);
      }
      this.opts.onStatusChange?.(failedItem, "failed");
      throw err;
    }
  }

  async flush(): Promise<OutboxFlushResult> {
    const items = await this.list();
    const delivered: string[] = [];
    const failed: Array<{ client_id: string; error: string }> = [];

    for (const item of items) {
      if (item.status !== "queued") continue;
      try {
        await this.sendSingle(item);
        delivered.push(item.client_id);
      } catch (err) {
        failed.push({
          client_id: item.client_id,
          error: err instanceof Error ? err.message : "Failed to send message",
        });
      }
    }

    return { delivered, failed };
  }

  async retry(clientId: string): Promise<void> {
    const items = await this.list();
    const target = items.find((i) => i.client_id === clientId);
    if (!target) return;
    await this.sendSingle(target);
  }

  async cancel(clientId: string): Promise<void> {
    const payload = this.inMemoryPayloads.get(clientId);
    if (payload) {
      zeroizeBytes(payload);
      this.inMemoryPayloads.delete(clientId);
    }
    const items = (await this.list()).filter((i) => i.client_id !== clientId);
    await this.saveItems(items);
  }

  wipeInMemoryPayloads(): void {
    for (const buf of this.inMemoryPayloads.values()) {
      zeroizeBytes(buf);
    }
    this.inMemoryPayloads.clear();
  }
}
