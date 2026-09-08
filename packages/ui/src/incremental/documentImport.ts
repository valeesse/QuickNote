const TARGET_BLOCK_BYTES = 64 * 1024;
const MIN_BLOCK_BYTES = 32 * 1024;

export interface DocumentImportBlock {
  hash: string;
  text: string;
  bytes: Uint8Array;
  byteLength: number;
  utf16Length: number;
}

export interface DocumentImportManifest {
  schema_version: 1;
  utf16_len: number;
  byte_len: number;
  blocks: string[];
}

/**
 * Streams a UTF-8 Markdown file into the same content-addressed block layout as
 * quicknote-protocol. Memory stays bounded to the browser stream buffer plus
 * roughly two blocks; the complete imported document is never duplicated.
 */
export async function streamMarkdownDocument(
  file: File,
  onUniqueBlock: (block: DocumentImportBlock) => Promise<void>,
): Promise<DocumentImportManifest> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder();
  const reader = file.stream().getReader();
  const hashes = new Set<string>();
  const manifest: DocumentImportManifest = {
    schema_version: 1,
    utf16_len: 0,
    byte_len: 0,
    blocks: [],
  };
  let buffered = "";

  const emit = async (text: string) => {
    const bytes = encoder.encode(text);
    const hash = await sha256(bytes);
    manifest.blocks.push(hash);
    manifest.byte_len += bytes.byteLength;
    manifest.utf16_len += text.length;
    if (!hashes.has(hash)) {
      hashes.add(hash);
      await onUniqueBlock({
        hash,
        text,
        bytes,
        byteLength: bytes.byteLength,
        utf16Length: text.length,
      });
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffered += decoder.decode(value, { stream: !done });
      if (done) {
        buffered += decoder.decode();
        break;
      }
      while (encoder.encode(buffered).byteLength > TARGET_BLOCK_BYTES) {
        const [block, rest] = splitBufferedText(buffered, encoder);
        await emit(block);
        buffered = rest;
      }
    }
    while (encoder.encode(buffered).byteLength > TARGET_BLOCK_BYTES) {
      const [block, rest] = splitBufferedText(buffered, encoder);
      await emit(block);
      buffered = rest;
    }
    if (buffered || manifest.blocks.length === 0) await emit(buffered);
    return manifest;
  } finally {
    reader.releaseLock();
  }
}

function splitBufferedText(text: string, encoder: TextEncoder): [string, string] {
  const bytes = encoder.encode(text);
  const target = previousUtf8Boundary(bytes, TARGET_BLOCK_BYTES);
  const minimum = previousUtf8Boundary(bytes, MIN_BLOCK_BYTES);
  const window = new TextDecoder().decode(bytes.subarray(minimum, target));
  const newline = window.lastIndexOf("\n");
  const splitByte = newline < 0
    ? target
    : minimum + encoder.encode(window.slice(0, newline + 1)).byteLength;
  const block = new TextDecoder().decode(bytes.subarray(0, splitByte));
  return [block, text.slice(block.length)];
}

function previousUtf8Boundary(bytes: Uint8Array, requested: number): number {
  let position = Math.min(requested, bytes.byteLength);
  while (position > 0 && position < bytes.byteLength && (bytes[position]! & 0xc0) === 0x80) {
    position -= 1;
  }
  return position;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}
