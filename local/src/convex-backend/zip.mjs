import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { open } from "node:fs/promises";
import { PassThrough, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInflateRaw, crc32 } from "node:zlib";
import { ConvexBackendCacheError } from "./errors.mjs";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_ENTRIES = 64;

function bad(message) {
  return new ConvexBackendCacheError("BAD_ARCHIVE", `Backend archive rejected: ${message}`);
}

async function readAt(handle, position, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw bad("unexpected end of file");
  return buffer;
}

async function findEntry(handle, fileSize, entryName) {
  const tailLength = Math.min(fileSize, 22 + 0xffff);
  const tail = await readAt(handle, fileSize - tailLength, tailLength);
  let eocd = -1;
  for (let i = tailLength - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === EOCD_SIGNATURE && i + 22 + tail.readUInt16LE(i + 20) === tailLength) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad("no end-of-central-directory record");
  const entries = tail.readUInt16LE(eocd + 10);
  const cdSize = tail.readUInt32LE(eocd + 12);
  const cdOffset = tail.readUInt32LE(eocd + 16);
  const eocdOffset = fileSize - tailLength + eocd;
  const multiDisk =
    tail.readUInt16LE(eocd + 4) !== 0 || tail.readUInt16LE(eocd + 6) !== 0 || tail.readUInt16LE(eocd + 8) !== entries;
  if (multiDisk) throw bad("multi-disk archive");
  if (entries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw bad("zip64 is not supported");
  if (entries === 0 || entries > MAX_ENTRIES) throw bad(`unexpected entry count ${entries}`);
  if (cdOffset + cdSize > eocdOffset) throw bad("central directory out of range");

  const directory = await readAt(handle, cdOffset, cdSize);
  const wanted = Buffer.from(entryName, "utf8");
  let match = null;
  let position = 0;
  for (let n = 0; n < entries; n += 1) {
    if (position + 46 > directory.length || directory.readUInt32LE(position) !== CENTRAL_SIGNATURE) {
      throw bad("corrupt central directory");
    }
    const nameLength = directory.readUInt16LE(position + 28);
    const next = position + 46 + nameLength + directory.readUInt16LE(position + 30) + directory.readUInt16LE(position + 32);
    if (next > directory.length) throw bad("corrupt central directory");
    const name = directory.subarray(position + 46, position + 46 + nameLength);
    if (name.equals(wanted)) {
      if (match) throw bad(`duplicate entry ${entryName}`);
      match = {
        flags: directory.readUInt16LE(position + 8),
        method: directory.readUInt16LE(position + 10),
        crc: directory.readUInt32LE(position + 16),
        compressedSize: directory.readUInt32LE(position + 20),
        size: directory.readUInt32LE(position + 24),
        localOffset: directory.readUInt32LE(position + 42),
      };
    }
    position = next;
  }
  if (!match) throw bad(`entry ${entryName} not found`);
  return { entry: match, cdOffset };
}

/**
 * Extracts exactly one named entry of a zip to `outPath` (created exclusively, mode 0600).
 * Other entries are never written. The output is checked against the archive's size and
 * CRC and capped at `expectedSize`; the caller compares the returned sha256 with its pin.
 */
export async function extractZipEntry(zipPath, entryName, outPath, expectedSize) {
  const handle = await open(zipPath, "r");
  let entry;
  let dataStart;
  try {
    const { size: fileSize } = await handle.stat();
    if (fileSize < 22) throw bad("file too small");
    const found = await findEntry(handle, fileSize, entryName);
    entry = found.entry;
    if (entry.flags & 0x41) throw bad("encrypted entries are not supported");
    if (entry.method !== 0 && entry.method !== 8) throw bad(`compression method ${entry.method}`);
    if (entry.size !== expectedSize) throw bad(`entry size ${entry.size}, expected ${expectedSize}`);
    if (entry.method === 0 && entry.compressedSize !== entry.size) throw bad("stored entry size mismatch");
    if (entry.compressedSize === 0) throw bad("empty entry");
    const local = await readAt(handle, entry.localOffset, 30);
    if (local.readUInt32LE(0) !== LOCAL_SIGNATURE) throw bad("bad local header");
    const nameLength = local.readUInt16LE(26);
    const localName = await readAt(handle, entry.localOffset + 30, nameLength);
    if (!localName.equals(Buffer.from(entryName, "utf8"))) throw bad("local header name mismatch");
    dataStart = entry.localOffset + 30 + nameLength + local.readUInt16LE(28);
    if (dataStart + entry.compressedSize > found.cdOffset) throw bad("entry data out of range");
  } finally {
    await handle.close();
  }

  const hash = createHash("sha256");
  let written = 0;
  let crc = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      written += chunk.length;
      if (written > expectedSize) return callback(bad("entry inflates past its declared size"));
      hash.update(chunk);
      crc = crc32(chunk, crc);
      callback(null, chunk);
    },
  });
  const source = (await open(zipPath, "r")).createReadStream({
    start: dataStart,
    end: dataStart + entry.compressedSize - 1,
  });
  try {
    await pipeline(
      source,
      entry.method === 8 ? createInflateRaw() : new PassThrough(),
      meter,
      createWriteStream(outPath, { flags: "wx", mode: 0o600 }),
    );
  } catch (cause) {
    if (cause instanceof ConvexBackendCacheError) throw cause;
    throw new ConvexBackendCacheError("BAD_ARCHIVE", `Backend archive could not be extracted: ${cause.message}`, { cause });
  }
  if (written !== entry.size) throw bad(`extracted ${written} bytes, expected ${entry.size}`);
  if (crc >>> 0 !== entry.crc) throw bad("CRC mismatch");
  return { size: written, sha256: hash.digest("hex") };
}
