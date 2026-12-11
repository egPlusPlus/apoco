import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ATTACHMENT_PROBLEMS,
  AttachmentAddResultSchema,
  AttachmentGetResultSchema,
  MAX_IMAGE_INPUT_BYTES,
  sniffImage,
} from '../../src/shared/attachmentIpc';
import './Attachments.css';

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

/** Images of composers that closed before sending them, by session. */
const parked = new Map<string, string>();

/**
 * The composer's image: the first file pasted or dropped, checked by size before it is read and
 * by its bytes (not its name or type) before it is sent to main, which checks it again.
 * `settled()` waits for an image still being added, so Enter right after a paste sends it.
 */
export function useAttachment(sessionId: string) {
  const [attachmentId, setId] = useState<string | null>(() => parked.get(sessionId) ?? null);
  const [adding, setAdding] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const current = useRef<string | null>(attachmentId);
  const pending = useRef<Promise<void>>(Promise.resolve());

  // A composer that closes (leaving the session, or the key gate after a 401) parks its image,
  // and the next one for the session picks it up. Like an unsaved draft, it doesn't outlive the app.
  useEffect(() => {
    parked.delete(sessionId);
    return () => {
      if (current.current === null) parked.delete(sessionId);
      else parked.set(sessionId, current.current);
    };
  }, [sessionId]);

  const set = useCallback((id: string | null) => {
    current.current = id;
    setId(id);
  }, []);

  const add = useCallback(
    async (file: File) => {
      const bridge = window.apoco;
      if (bridge === undefined) return;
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
        if (r.ok) set(r.attachmentId);
        else setProblem(ATTACHMENT_PROBLEMS[r.error]);
      } catch {
        setProblem(ATTACHMENT_PROBLEMS.failed);
      }
    },
    [set],
  );

  const attach = useCallback(
    (files: FileList) => {
      const file = files[0];
      if (file === undefined) return;
      setProblem(null);
      setAdding(true);
      const run = pending.current.then(() => add(file));
      pending.current = run;
      void run.finally(() => {
        if (pending.current === run) setAdding(false);
      });
    },
    [add],
  );

  /** The image to send: waits for one still being added. */
  const settled = useCallback(async (): Promise<string | null> => {
    await pending.current;
    return current.current;
  }, []);

  const clear = useCallback(() => {
    set(null);
    setProblem(null);
  }, [set]);

  /** After a send: clears the image only if it is still the one that was sent. */
  const clearIf = useCallback(
    (id: string | null) => {
      if (id !== null && current.current === id) set(null);
    },
    [set],
  );

  /** A 401 gave a message back: its image comes back too, unless another is attached. */
  const restore = useCallback(
    (id: string) => {
      if (current.current === null) set(id);
    },
    [set],
  );

  return { attachmentId, adding, problem, attach, settled, clear, clearIf, restore };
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
