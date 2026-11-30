// A stored ZIP writer for evidence bundles (TB-059, ADR 0041): every entry stored (method 0), sizes and CRC-32 in a
// data descriptor after the bytes, UTF-8 names, no ZIP64. One source chunk is in flight at a time, whatever the size.
import { Readable } from "node:stream";
import { crc32 } from "node:zlib";

export type ZipEntry = { name: string; data: Buffer } | { name: string; size: number; open(): Promise<Readable> };

/** Bit 3: CRC and sizes follow the data; bit 11: the name is UTF-8. */
const FLAGS = 0x0808;
const VERSION = 20;

/** False for a name an unzip could place outside its folder or not show: empty, over 255 bytes, a leading "/", an empty or ".." segment, "\", control characters. */
export function zipName(name: string): boolean {
  return (
    name.length > 0 &&
    Buffer.byteLength(name) <= 255 &&
    !name.includes("\\") &&
    !/[\u0000-\u001f\u007f-\u009f]/.test(name) &&
    !name.split("/").some((segment) => segment === "" || segment === "..")
  );
}

/** The DOS time and date fields of `at` (local time, two-second steps). */
function dosTime(at: Date): [time: number, date: number] {
  return [(at.getHours() << 11) | (at.getMinutes() << 5) | (at.getSeconds() >> 1), ((at.getFullYear() - 1980) << 9) | ((at.getMonth() + 1) << 5) | at.getDate()];
}

/**
 * The archive of `entries`, in order. Names are checked before anything is read (a bad or repeated name throws here);
 * a source that gives more or fewer bytes than its `size`, or fails, errors the stream, so a reader never gets a
 * shorter archive that looks whole. Destroying the stream destroys the source being read.
 */
export function zipStream(entries: ZipEntry[]): Readable {
  const names = new Set<string>();
  for (const entry of entries) {
    if (!zipName(entry.name) || names.has(entry.name)) throw new Error("zip-name");
    names.add(entry.name);
  }
  if (entries.length > 0xffff) throw new Error("zip-entries");
  const [time, date] = dosTime(new Date());

  async function* write() {
    const central: Buffer[] = [];
    let offset = 0;
    for (const entry of entries) {
      const name = Buffer.from(entry.name);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(VERSION, 4);
      local.writeUInt16LE(FLAGS, 6);
      local.writeUInt16LE(time, 10);
      local.writeUInt16LE(date, 12);
      local.writeUInt16LE(name.length, 26);
      yield Buffer.concat([local, name]);

      let crc = 0;
      let size = 0;
      if ("data" in entry) {
        crc = crc32(entry.data);
        size = entry.data.length;
        if (size) yield entry.data;
      } else {
        const source = await entry.open();
        try {
          for await (const chunk of source as AsyncIterable<Buffer>) {
            size += chunk.length;
            if (size > entry.size) throw new Error("zip-source-size");
            crc = crc32(chunk, crc);
            yield chunk;
          }
        } finally {
          source.destroy();
        }
        if (size !== entry.size) throw new Error("zip-source-size");
      }

      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(crc, 4);
      descriptor.writeUInt32LE(size, 8);
      descriptor.writeUInt32LE(size, 12);
      yield descriptor;

      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(VERSION, 4);
      header.writeUInt16LE(VERSION, 6);
      header.writeUInt16LE(FLAGS, 8);
      header.writeUInt16LE(time, 12);
      header.writeUInt16LE(date, 14);
      header.writeUInt32LE(crc, 16);
      header.writeUInt32LE(size, 20);
      header.writeUInt32LE(size, 24);
      header.writeUInt16LE(name.length, 28);
      header.writeUInt32LE(offset, 42);
      central.push(header, name);
      offset += local.length + name.length + size + descriptor.length;
      // No ZIP64: a bundle is capped far below 4 GiB, so this only guards the format.
      if (offset > 0xffffffff) throw new Error("zip-too-large");
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(entries.length, 8);
    end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);
    yield Buffer.concat([directory, end]);
  }

  return Readable.from(write(), { objectMode: false });
}
