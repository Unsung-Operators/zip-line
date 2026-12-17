import { randomUUID } from "node:crypto";

/** SNS and SQS cap a message at 256 KiB including attributes; keep headroom. */
const INLINE_LIMIT_BYTES = 200 * 1024;

export type Envelope = {
  id: string;
  idempotencyKey: string;
  groupId?: string;
  /** Inline JSON payload, or absent when `pointer` is set. */
  payload?: unknown;
  pointer?: { bucket: string; key: string };
};

export type PayloadStore = {
  /** Returns the envelope to send: inline when small, otherwise the payload goes to S3. */
  pack(envelope: Omit<Envelope, "pointer">): Promise<Envelope>;
  unpack(envelope: Envelope): Promise<unknown>;
};

/** The slice of S3Client the store uses; index.ts loads the real client lazily. */
export type S3Like = { send(command: never): Promise<unknown> };

export function createS3PayloadStore(
  s3: S3Like,
  bucket: string,
  limit = INLINE_LIMIT_BYTES,
): PayloadStore {
  return {
    async pack(envelope) {
      const size = Buffer.byteLength(JSON.stringify(envelope));
      if (size <= limit) return envelope;
      const key = `bus/${new Date().toISOString().slice(0, 10)}/${randomUUID()}.json`;
      const { PutObjectCommand } = await import("@aws-sdk/client-s3");
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: JSON.stringify(envelope.payload),
          ContentType: "application/json",
        }) as never,
      );
      const { payload: _payload, ...rest } = envelope;
      return { ...rest, pointer: { bucket, key } };
    },
    async unpack(envelope) {
      if (!envelope.pointer) return envelope.payload;
      const { GetObjectCommand } = await import("@aws-sdk/client-s3");
      const out = (await s3.send(
        new GetObjectCommand({
          Bucket: envelope.pointer.bucket,
          Key: envelope.pointer.key,
        }) as never,
      )) as { Body?: { transformToString(): Promise<string> } };
      return JSON.parse((await out.Body?.transformToString()) ?? "null");
    },
  };
}
