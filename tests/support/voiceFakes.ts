// Fake voice models for tests: a few bytes with the right magic. Real models are never downloaded.

/** whisper.cpp's GGML_FILE_MAGIC, 0x67676d6c, as a little-endian uint32: "lmgg". */
export const GGML = Buffer.from([0x6c, 0x6d, 0x67, 0x67]);
/** The 11 int32 hparams whisper.cpp reads right after the magic. */
export const HPARAMS = Buffer.alloc(11 * 4, 1);

export function fakeWhisper(extra = Buffer.from('tensors')): Buffer {
  return Buffer.concat([GGML, HPARAMS, extra]);
}
/** An ONNX ModelProto starts with field 1 (ir_version), varint: tag byte 0x08. */
export function fakeOnnx(): Buffer {
  return Buffer.from([0x08, 0x07, 0x12, 0x04, 0x74, 0x65, 0x73, 0x74]);
}
export function fakePiperConfig(sampleRate = 22050): string {
  return JSON.stringify({ audio: { sample_rate: sampleRate }, phoneme_id_map: { a: [1], b: [2] } });
}
