import { execFile, type ChildProcess } from 'node:child_process';
import { LISTEN_SAMPLE_RATE, MAX_TRANSCRIPT_CHARS } from '../../shared/listenIpc.js';

/** Longer than whisper.cpp takes on 30 s of audio, short enough that a hung run is noticed. */
const DEFAULT_TIMEOUT_MS = 60_000;
/** Far more text than 30 s of speech, so a runaway output is cut off, not buffered. */
const MAX_STDOUT_BYTES = 256 * 1024;

/**
 * whisper-cli's arguments, fixed: the model, the WAV on stdin (-f -), no logs (-np), no
 * timestamps (-nt), and the plain-text result on stdout (-otxt -of -). No audio touches disk.
 */
export function whisperArgs(model: string): string[] {
  return ['-m', model, '-f', '-', '-np', '-nt', '-otxt', '-of', '-'];
}

/** A 16 kHz mono 16-bit PCM WAV of these samples, as whisper-cli reads it from stdin. */
export function wavBytes(samples: Int16Array): Buffer {
  const data = samples.length * 2;
  const wav = Buffer.alloc(44 + data);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + data, 4);
  wav.write('WAVEfmt ', 8, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(LISTEN_SAMPLE_RATE, 24);
  wav.writeUInt32LE(LISTEN_SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(data, 40);
  samples.forEach((s, i) => wav.writeInt16LE(s, 44 + i * 2));
  return wav;
}

/** whisper-cli's text output as one line, without its [BLANK_AUDIO] markers, cut to the limit. */
export function transcriptText(stdout: string): string {
  return stdout
    .replace(/\[BLANK_AUDIO\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TRANSCRIPT_CHARS);
}

export interface WhisperCliOptions {
  /** The whisper-cli executable that ships with the app. */
  readonly binary: string;
  readonly timeoutMs?: number;
}

/**
 * Runs whisper-cli once per utterance with execFile (never a shell) and keeps hold of every
 * running process, so close() can kill them all when the app quits. Errors never carry
 * whisper's output, which could hold what was said.
 */
export class WhisperCli {
  private readonly children = new Set<ChildProcess>();
  private closed = false;

  constructor(private readonly options: WhisperCliOptions) {}

  get running(): number {
    return this.children.size;
  }

  transcribe(model: string, samples: Int16Array): Promise<string> {
    if (this.closed) return Promise.reject(new Error('whisper-cli is closed'));
    return new Promise((resolve, reject) => {
      const child = execFile(
        this.options.binary,
        whisperArgs(model),
        {
          timeout: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          killSignal: 'SIGKILL',
          maxBuffer: MAX_STDOUT_BYTES,
          encoding: 'utf8',
        },
        (error, stdout) => {
          this.children.delete(child);
          if (error === null) resolve(transcriptText(stdout));
          else reject(new Error('whisper-cli failed'));
        },
      );
      this.children.add(child);
      // A process that exits before reading all of stdin is reported by the callback above.
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(wavBytes(samples));
    });
  }

  /** Kills every running whisper-cli and refuses new runs. */
  close(): void {
    this.closed = true;
    for (const child of this.children) child.kill('SIGKILL');
  }
}
