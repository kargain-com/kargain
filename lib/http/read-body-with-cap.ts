/** Minimal response surface shared by undici and the Web Fetch API. */
export type BodyCapResponse = {
  headers: { get(name: string): string | null };
  body: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<void>;
    };
  } | null;
  text(): Promise<string>;
};

/**
 * Read a response body as text, abandoning when Content-Length or streamed
 * bytes exceed `maxBytes`. Cancels the stream reader on oversize.
 */
export async function readBodyWithCap(
  response: BodyCapResponse,
  maxBytes: number,
): Promise<string | null> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader != null) {
    const length = Number(lengthHeader);
    if (Number.isFinite(length) && length > maxBytes) return null;
  }

  if (!response.body) {
    const text = await response.text();
    if (text.length > maxBytes) return null;
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(merged);
}

/**
 * Read a response body as bytes, abandoning when Content-Length or streamed
 * bytes exceed `maxBytes`. Cancels the stream reader on oversize.
 */
export async function readBodyBytesWithCap(
  response: BodyCapResponse,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader != null) {
    const length = Number(lengthHeader);
    if (Number.isFinite(length) && length > maxBytes) return null;
  }

  if (!response.body) {
    const text = await response.text();
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > maxBytes) return null;
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}
