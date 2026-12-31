// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { ATTACHMENT_SIZE_LIMITS_MB } from "@/lib/attachments";
import type { NativeAction } from "@/lib/nativeWorkspace";

export const nativeAttachmentLimit = ATTACHMENT_SIZE_LIMITS_MB.file * 1024 * 1024;
const chunkBytes = 192 * 1024;

/** A single in-memory file for the current editor lease. No upload or persistence here. */
export class NativeComposerAttachment {
  private transfer?: {
    id: string;
    name: string;
    type: string;
    size: number;
    received: number;
    parts: BlobPart[];
  };
  private expiry?: ReturnType<typeof setTimeout>;

  reset() {
    clearTimeout(this.expiry);
    this.transfer = undefined;
  }

  get busy() {
    return !!this.transfer;
  }

  receive(action: NativeAction, addFiles: (files: File[]) => void): boolean {
    const { id, type, value, detail, index } = action;
    if (!id) return false;
    if (type === "fileStart") {
      if (
        this.busy ||
        !value ||
        value.length > 255 ||
        value === "." ||
        value === ".." ||
        /[/\\\p{Cc}]/u.test(value) ||
        !detail ||
        detail.length > 255 ||
        !/^[\w.+-]+\/[\w.+-]+$/.test(detail) ||
        index === undefined ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index > nativeAttachmentLimit
      )
        return false;
      this.transfer = { id, name: value, type: detail, size: index, received: 0, parts: [] };
      this.armExpiry();
      return true;
    }

    const file = this.transfer;
    if (!file || file.id !== id) return false;
    if (type === "fileCancel") {
      this.reset();
      return true;
    }
    if (type === "fileEnd") {
      this.reset();
      if (index !== file.size || file.received !== file.size) return false;
      addFiles([new File(file.parts, file.name, { type: file.type })]);
      return true;
    }
    if (type !== "fileChunk") return false;
    const length = Math.min(file.size - file.received, chunkBytes);
    if (!value || index !== file.received || value.length !== 4 * Math.ceil(length / 3)) {
      this.reset();
      return false;
    }
    let decoded: string;
    try {
      decoded = atob(value);
    } catch {
      this.reset();
      return false;
    }
    if (decoded.length !== length) {
      this.reset();
      return false;
    }
    file.parts.push(Uint8Array.from(decoded, (char) => char.charCodeAt(0)));
    file.received += length;
    this.armExpiry();
    return true;
  }

  private armExpiry() {
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.reset(), 30_000);
  }
}
