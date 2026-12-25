import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { createDeflateRaw, crc32 } from 'node:zlib';

const partSize = 1024 * 1024;
const capacity = 2 ** 32;

export function workspaceZip(save: (ordinal: number, part: Buffer) => Promise<void>) {
  let buffer = Buffer.allocUnsafe(partSize);
  let used = 0;
  let ordinal = 0;
  let length = 0;
  const hash = createHash('sha256');
  const directory: Buffer[] = [];
  async function write(data: Buffer) {
    length += data.length;
    if (length >= capacity) throw new Error('ZIP capacity exceeded');
    hash.update(data);
    let offset = 0;
    while (offset < data.length) {
      const n = data.copy(buffer, used, offset);
      used += n;
      offset += n;
      if (used === partSize) {
        await save(ordinal++, buffer);
        buffer = Buffer.allocUnsafe(partSize);
        used = 0;
      }
    }
  }
  async function entry(path: string, source: AsyncIterable<Uint8Array>) {
    if (directory.length >= 65534) throw new Error('ZIP entry limit exceeded');
    const name = Buffer.from(path);
    const start = length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0808, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(33, 12);
    local.writeUInt16LE(name.length, 26);
    await write(local);
    await write(name);
    const offset = length;
    let crc = 0;
    let size = 0;
    async function* checked() {
      for await (const chunk of source) {
        size += chunk.byteLength;
        if (size >= capacity) throw new Error('ZIP entry too large');
        crc = crc32(chunk, crc);
        yield chunk;
      }
    }
    await pipeline(checked(), createDeflateRaw(), async parts => {
      for await (const chunk of parts) await write(chunk);
    });
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(length - offset, 8);
    descriptor.writeUInt32LE(size, 12);
    await write(descriptor);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 14);
    descriptor.copy(central, 16, 4);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(start, 42);
    directory.push(Buffer.concat([central, name]));
  }
  async function finish() {
    const start = length;
    for (const record of directory) await write(record);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50);
    end.writeUInt16LE(directory.length, 8);
    end.writeUInt16LE(directory.length, 10);
    end.writeUInt32LE(length - start, 12);
    end.writeUInt32LE(start, 16);
    await write(end);
    if (used) await save(ordinal, buffer.subarray(0, used));
    return { size: length, sha256: hash.digest('hex') };
  }
  return { entry, finish };
}
