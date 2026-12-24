/**
 * Finds the conversations in an export .zip, without unpacking the rest.
 *
 * Only the conversation files leave the browser: images and attachments, which
 * can be most of an export, are not read. Format: https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
 */
(() => {
  'use strict';

  /** Large ChatGPT exports have conversations-000.json, conversations-001.json and so on. */
  const CONVERSATIONS = /(?:^|[\\/])(conversations(?:[-_]\d+)?\.json)$/i;
  const END = 0x06054b50, END_64 = 0x06064b50, END_64_LOCATOR = 0x07064b50, ENTRY = 0x02014b50, LOCAL = 0x04034b50;
  const IN_ZIP64 = 0xffffffff;
  const DAMAGED = 'This .zip is damaged or incomplete. Download the export again.';

  const read = async (file, start, length) => {
    if (start < 0 || start + length > file.size) throw new Error(DAMAGED);
    return new DataView(await file.slice(start, start + length).arrayBuffer());
  };
  const long = (view, at) => Number(view.getBigUint64(at, true));

  const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
    for (let bit = 0; bit < 8; bit++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
    return n;
  });
  /** The checksum that a .zip has of each file, over one more piece. Starts and ends inverted. */
  const checksum = (crc, bytes) => {
    for (let i = 0; i < bytes.length; i++) crc = CRC[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return crc;
  };

  /** Where the list of files is, from the end of the .zip. */
  async function findDirectory(file) {
    // The end record is 22 bytes, and a comment of up to 65,535 bytes can follow it.
    const length = Math.min(file.size, 22 + 0xffff);
    const tail = await read(file, file.size - length, length);
    let at = length - 22;
    while (at >= 0 && !(tail.getUint32(at, true) === END && at + 22 + tail.getUint16(at + 20, true) === length)) at--;
    if (at < 0) throw new Error(DAMAGED);

    const start = file.size - length + at;
    const locator = start >= 20 && (await read(file, start - 20, 20));
    if (locator && locator.getUint32(0, true) === END_64_LOCATOR) {
      const end = await read(file, long(locator, 8), 56);
      if (end.getUint32(0, true) !== END_64) throw new Error(DAMAGED);
      return { size: long(end, 40), offset: long(end, 48) };
    }
    return { size: tail.getUint32(at + 12, true), offset: tail.getUint32(at + 16, true) };
  }

  /** Files over 4 GB, or behind that much, have these numbers in an extra field. */
  function readZip64(view, start, end, entry) {
    for (let at = start; at + 4 <= end; at += 4 + view.getUint16(at + 2, true)) {
      if (view.getUint16(at, true) !== 1) continue;
      let field = at + 4;
      for (const name of ['size', 'packed', 'offset']) {
        if (entry[name] !== IN_ZIP64) continue;
        entry[name] = long(view, field);
        field += 8;
      }
    }
    return entry;
  }

  /** The conversation files: `{ name, size, crc, stream() }`, in the order of their names. */
  async function openExport(file) {
    try {
      return await findConversations(file);
    } catch (err) {
      throw err?.name === 'RangeError' ? new Error(DAMAGED) : err; // What DataView throws for a wrong length
    }
  }

  async function findConversations(file) {
    const directory = await findDirectory(file);
    const view = await read(file, directory.offset, directory.size);
    const found = [];
    for (let at = 0; at < directory.size; ) {
      if (at + 46 > directory.size || view.getUint32(at, true) !== ENTRY) throw new Error(DAMAGED);
      const nameEnd = at + 46 + view.getUint16(at + 28, true);
      const extraEnd = nameEnd + view.getUint16(at + 30, true);
      const path = new TextDecoder().decode(new Uint8Array(view.buffer, at + 46, nameEnd - at - 46));
      const [, name] = path.startsWith('__MACOSX/') ? [] : CONVERSATIONS.exec(path) ?? [];
      if (name) {
        found.push(readZip64(view, nameEnd, extraEnd, {
          name,
          path,
          encrypted: (view.getUint16(at + 8, true) & 1) === 1,
          method: view.getUint16(at + 10, true),
          crc: view.getUint32(at + 16, true),
          packed: view.getUint32(at + 20, true),
          size: view.getUint32(at + 24, true),
          offset: view.getUint32(at + 42, true),
        }));
      }
      at = extraEnd + view.getUint16(at + 32, true);
    }
    found.sort((a, b) => a.path.localeCompare(b.path, 'en', { numeric: true }));
    return Promise.all(found.map((entry) => openEntry(file, entry)));
  }

  async function openEntry(file, { name, encrypted, method, crc, packed, size, offset }) {
    if (encrypted) throw new Error('This .zip has a password. Unpack it and upload the .json files.');
    if (method !== 0 && method !== 8) throw new Error('This .zip is packed in a way that MindSpring cannot read. Unpack it and upload the .json files.');
    const header = await read(file, offset, 30);
    if (header.getUint32(0, true) !== LOCAL) throw new Error(DAMAGED);
    const start = offset + 30 + header.getUint16(26, true) + header.getUint16(28, true);
    if (start + packed > file.size) throw new Error(DAMAGED);
    const data = file.slice(start, start + packed);
    return { name, size, crc, stream: () => (method === 0 ? data.stream() : data.stream().pipeThrough(new DecompressionStream('deflate-raw'))) };
  }

  /** The content in Blobs of exactly `partSize`, and a last one with the rest. Holds one part in memory. */
  async function* readParts(source, partSize) {
    let chunks = [];
    let length = 0;
    let total = 0;
    let crc = -1;
    const reader = source.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (source.crc !== undefined) crc = checksum(crc, value);
        for (let rest = value; rest.length > 0; ) {
          const piece = rest.subarray(0, partSize - length);
          chunks.push(piece);
          length += piece.length;
          rest = rest.subarray(piece.length);
          if (length < partSize) continue;
          yield new Blob(chunks);
          chunks = [];
          length = 0;
        }
      }
    } catch (err) {
      throw err?.name === 'TypeError' ? new Error(DAMAGED) : err; // What DecompressionStream throws
    }
    if (total !== source.size || (source.crc !== undefined && (~crc >>> 0) !== source.crc)) throw new Error(DAMAGED);
    if (length > 0) yield new Blob(chunks);
  }

  window.MindSpringExport = { openExport, readParts };
})();
