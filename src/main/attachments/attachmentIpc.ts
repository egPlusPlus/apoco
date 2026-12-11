import type { Tracer } from '@opentelemetry/api';
import { z } from 'zod';
import {
  AttachmentAddRequestSchema,
  AttachmentAddResultSchema,
  AttachmentGetResultSchema,
  attachmentChannels,
} from '../../shared/attachmentIpc.js';
import { UlidSchema } from '../../shared/sessionIpc.js';
import { guarded, type IpcLike } from '../ipcGuard.js';
import type { IpcFeature } from '../ipcHandlers.js';
import { appAttachments, type AttachmentStore } from './attachmentStore.js';

export interface AttachmentIpcDeps {
  readonly store: Pick<AttachmentStore, 'add' | 'dataUrl'>;
  readonly tracer: Tracer;
}

/** attachment:add and query:attachment, behind the guard; spans hold sizes, dims and ids only. */
export function registerAttachmentIpc(ipc: IpcLike, deps: AttachmentIpcDeps): void {
  const { store, tracer } = deps;

  guarded(ipc, attachmentChannels.add, {
    args: z.tuple([AttachmentAddRequestSchema]),
    result: AttachmentAddResultSchema,
    // Not bytes, empty, or over the cap the window checks before reading: nothing is stored.
    refused: { ok: false, error: 'unsupported' },
    trace: { tracer, span: 'attachment.add' },
    run: async (span, bytes) => {
      span?.setAttribute('attachment.input_bytes', bytes.byteLength);
      const r = await store.add(bytes);
      if (!r.ok) {
        span?.setAttribute('attachment.error', r.error);
        return r;
      }
      const { image } = r;
      span?.setAttributes({
        'attachment.id': image.id,
        'attachment.mime': image.mime,
        'attachment.bytes': image.bytes,
        'attachment.input_width': image.input.width,
        'attachment.input_height': image.input.height,
        'attachment.width': image.stored.width,
        'attachment.height': image.stored.height,
        'attachment.deduped': image.deduped,
      });
      return { ok: true, attachmentId: image.id };
    },
  });

  guarded(ipc, attachmentChannels.get, {
    args: z.tuple([UlidSchema]),
    result: AttachmentGetResultSchema,
    trace: { tracer, span: 'query.attachment' },
    run: async (span, attachmentId) => {
      const url = await store.dataUrl(attachmentId);
      span?.setAttributes({ 'attachment.id': attachmentId, 'attachment.found': url !== null });
      return url;
    },
  });
}

declare module '../ipcHandlers.js' {
  interface IpcDeps {
    readonly attachments: AttachmentIpcDeps;
  }
}

/** The attachments feature: the app's attachments folder (shared with turns) and its handlers. */
export const ipcFeature: IpcFeature<'attachments'> = {
  open: (app) => ({ deps: { attachments: { store: appAttachments(app), tracer: app.tracer } } }),
  register: (ipc, deps) => {
    registerAttachmentIpc(ipc, deps.attachments);
  },
};
