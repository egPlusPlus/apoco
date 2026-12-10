import { useCallback, useEffect, useState } from 'react';
import {
  ATTACHMENT_PROBLEMS,
  AttachmentAddResultSchema,
  AttachmentGetResultSchema,
  MAX_IMAGE_INPUT_BYTES,
  sniffImage,
} from '../../src/shared/attachmentIpc';

/** A stored image, fetched from main as a data: URL (the CSP allows data: images, nothing else). */
export function AttachmentImage({ id }: { id: string }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    window.apoco
      ?.getAttachment(id)
      .then((r) => {
        const url = AttachmentGetResultSchema.parse(r);
        if (live) setSrc(url);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [id]);
  return src === null ? null : <img className="attachment" src={src} alt="Attached image" />;
}

/**
 * The composer's image: the first file pasted or dropped, checked by size before it is read and
 * by its bytes (not its name or type) before it is sent to main, which checks it again.
 */
export function useAttachment() {
  const [attachmentId, setAttachmentId] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const attach = useCallback(async (files: FileList) => {
    const file = files[0];
    const bridge = window.apoco;
    if (file === undefined || bridge === undefined) return;
    setProblem(null);
    if (file.size > MAX_IMAGE_INPUT_BYTES) {
      setProblem(ATTACHMENT_PROBLEMS['too-large']);
      return;
    }
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (sniffImage(bytes) === null) {
        setProblem(ATTACHMENT_PROBLEMS.unsupported);
        return;
      }
      const r = AttachmentAddResultSchema.parse(await bridge.addAttachment(bytes));
      if (r.ok) setAttachmentId(r.attachmentId);
      else setProblem(ATTACHMENT_PROBLEMS[r.error]);
    } catch {
      setProblem(ATTACHMENT_PROBLEMS.failed);
    }
  }, []);

  const clear = useCallback(() => {
    setAttachmentId(null);
    setProblem(null);
  }, []);

  return { attachmentId, problem, attach, clear };
}

export function PendingAttachment({ id, onRemove }: { id: string; onRemove: () => void }) {
  return (
    <div className="attachment-pending" data-testid="attachment-pending">
      <AttachmentImage id={id} />
      <button type="button" onClick={onRemove}>
        Remove image
      </button>
    </div>
  );
}
