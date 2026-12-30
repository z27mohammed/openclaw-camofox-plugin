export async function readByteStreamWithLimit(
  stream: AsyncIterable<unknown>,
  options: {
    maxBytes: number;
    onOverflow?: (params: { size: number; maxBytes: number }) => Error;
  },
): Promise<Buffer> {
  const { maxBytes } = options;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk as Uint8Array);
    size += buffer.byteLength;
    if (size > maxBytes) {
      throw (
        options.onOverflow?.({ size, maxBytes }) ??
        new Error(`Content too large: ${size} bytes (limit: ${maxBytes} bytes)`)
      );
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, size);
}