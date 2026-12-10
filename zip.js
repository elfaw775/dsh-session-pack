/**
 * 零依赖 ZIP 读写（只用 node:fs / node:path / node:zlib / node:stream）。
 *
 * 写：逐条 entry 计算 CRC32 与 raw DEFLATE，落盘；已经压缩过的格式（.zstd/.png/...）
 *     直接 STORE，不做无意义的 deflate。最后写中央目录与 EOCD。
 * 读：解析 EOCD → 中央目录 → local header；按区间随机读取，不把整包读进内存；
 *     解压到目录时逐条流式写盘，峰值内存是一个分块。
 *
 * 支持 UTF-8 文件名、STORE/DEFLATE、目录条目、其它工具生成的普通 ZIP。
 * 不支持（遇到即明确报错）：ZIP64（单条 ≥ 4 GiB 或条目 > 65535）、加密、分卷。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// ---------------------------------------------------------------- CRC32

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

/**
 * 计算 CRC32 的增量值。
 * @param {Buffer} buf
 * @param {number} [seed] - 上一段返回的值；分段计算时直接传回
 * @returns {number} 可直接与 entry.crc 比较的值
 */
export function crc32(buf, seed = 0) {
  let c = ~seed;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

// ---------------------------------------------------------------- 常量

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const MAX32 = 0xffffffff;

/** 已压缩格式直接 STORE。 */
const ALREADY_COMPRESSED = new Set([
  '.zstd', '.zip', '.gz', '.bz2', '.xz', '.7z', '.rar',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.avif',
  '.mp4', '.mov', '.m4a', '.mp3', '.webm', '.pdf', '.docx', '.xlsx', '.pptx',
]);

function isAlreadyCompressed(name) {
  const dot = name.lastIndexOf('.');
  return dot >= 0 && ALREADY_COMPRESSED.has(name.slice(dot).toLowerCase());
}

function dosDateTime(when) {
  const date = when instanceof Date && !Number.isNaN(when.getTime()) ? when : new Date();
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

// ---------------------------------------------------------------- 写

/** 顺序写一个 ZIP 文件。 */
export class ZipWriter {
  /**
   * @param {string} filePath - 输出路径（覆盖）
   * @param {{ level?: number }} [options] - DEFLATE 级别 0..9
   */
  constructor(filePath, options = {}) {
    this.level = options.level ?? 6;
    this.fd = fs.openSync(filePath, 'w');
    this.offset = 0;
    this.entries = [];
    this.finished = false;
  }

  #write(buf) {
    fs.writeSync(this.fd, buf, 0, buf.length, this.offset);
    this.offset += buf.length;
  }

  /** 目录条目。 */
  addDirectory(name) {
    this.#addEntry(name.replace(/\/+$/, '') + '/', Buffer.alloc(0), true);
  }

  /** 内存内容。 */
  addBuffer(name, data, options = {}) {
    this.#addEntry(name, Buffer.isBuffer(data) ? data : Buffer.from(data), false, options.date);
  }

  /** 磁盘文件（读入该文件后压缩，内存 = 该文件大小）。 */
  addFile(name, filePath, options = {}) {
    const st = fs.statSync(filePath);
    this.#addEntry(name, fs.readFileSync(filePath), false, options.date ?? st.mtime);
  }

  #addEntry(name, body, isDir, when) {
    if (this.finished) throw new Error('ZipWriter 已关闭');
    const nameBuf = Buffer.from(name, 'utf8');
    if (nameBuf.length > 0xffff) throw new Error(`ZIP 条目名过长：${name}`);
    if (body.length >= MAX32 || this.offset >= MAX32) throw new Error('内容超出经典 ZIP 的 4 GiB 限制（ZIP64 未实现）');

    const crc = isDir ? 0 : crc32(body);
    let method = 0;
    let payload = body;
    if (!isDir && this.level > 0 && body.length > 0 && !isAlreadyCompressed(name)) {
      const deflated = zlib.deflateRawSync(body, { level: this.level });
      if (deflated.length < body.length) {
        method = 8;
        payload = deflated;
      }
    }

    const { time, date } = dosDateTime(when);
    const localOffset = this.offset;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(body.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    this.#write(local);
    this.#write(nameBuf);
    this.#write(payload);

    this.entries.push({ nameBuf, method, time, date, crc, compressedSize: payload.length, size: body.length, localOffset, isDir });
  }

  /** 写中央目录与 EOCD，关闭文件。 */
  close() {
    if (this.finished) return { entries: this.entries.length, bytes: this.offset };
    if (this.entries.length > 0xffff) throw new Error('条目超过 65535，需要 ZIP64（未实现）');
    const cdStart = this.offset;
    for (const e of this.entries) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(SIG_CENTRAL, 0);
      header.writeUInt16LE(20, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0800, 8);
      header.writeUInt16LE(e.method, 10);
      header.writeUInt16LE(e.time, 12);
      header.writeUInt16LE(e.date, 14);
      header.writeUInt32LE(e.crc, 16);
      header.writeUInt32LE(e.compressedSize, 20);
      header.writeUInt32LE(e.size, 24);
      header.writeUInt16LE(e.nameBuf.length, 28);
      header.writeUInt16LE(0, 30);
      header.writeUInt16LE(0, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(0, 36);
      header.writeUInt32LE(e.isDir ? 0x10 : 0, 38);
      header.writeUInt32LE(e.localOffset, 42);
      this.#write(header);
      this.#write(e.nameBuf);
    }
    const cdSize = this.offset - cdStart;
    if (cdSize >= MAX32 || cdStart >= MAX32) throw new Error('中央目录超过 4 GiB（ZIP64 未实现）');
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(SIG_EOCD, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(this.entries.length, 8);
    eocd.writeUInt16LE(this.entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(cdStart, 16);
    eocd.writeUInt16LE(0, 20);
    this.#write(eocd);
    fs.closeSync(this.fd);
    this.finished = true;
    return { entries: this.entries.length, bytes: this.offset };
  }
}

/** 把目录递归写成一个 ZIP。 */
export function zipDirectoryToFile(dir, zipPath, options = {}) {
  const writer = new ZipWriter(zipPath, options);
  const seenDirs = new Set();
  const walk = (current, prefix) => {
    const items = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const item of items) {
      const abs = path.join(current, item.name);
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) {
        if (!seenDirs.has(rel)) {
          seenDirs.add(rel);
          writer.addDirectory(rel);
        }
        walk(abs, rel);
      } else if (item.isFile()) {
        writer.addFile(rel, abs);
      }
    }
  };
  walk(dir, '');
  return writer.close();
}

// ---------------------------------------------------------------- 读

/** 随机访问式 ZIP 读取器。 */
export class ZipReader {
  constructor(filePath) {
    this.filePath = filePath;
    this.fd = fs.openSync(filePath, 'r');
    this.size = fs.fstatSync(this.fd).size;
    this.entries = this.#readCentralDirectory();
  }

  #readRange(position, length) {
    if (length === 0) return Buffer.alloc(0);
    if (position + length > this.size) throw new Error('ZIP 读取越界（文件可能被截断）');
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(this.fd, buf, read, length - read, position + read);
      if (n <= 0) throw new Error('ZIP 读取提前结束');
      read += n;
    }
    return buf;
  }

  #readCentralDirectory() {
    const tailLen = Math.min(this.size, 66000);
    const tail = this.#readRange(this.size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('不是有效的 ZIP（找不到 EOCD）');
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdStart = tail.readUInt32LE(eocd + 16);
    if (cdStart === MAX32 || cdSize === MAX32 || count === 0xffff) throw new Error('暂不支持 ZIP64 压缩包');
    const cd = this.#readRange(cdStart, cdSize);

    const entries = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (cd.readUInt32LE(p) !== SIG_CENTRAL) throw new Error(`中央目录第 ${i} 条签名不匹配`);
      const method = cd.readUInt16LE(p + 10);
      const crc = cd.readUInt32LE(p + 16);
      const compressedSize = cd.readUInt32LE(p + 20);
      const size = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const localOffset = cd.readUInt32LE(p + 42);
      const name = cd.subarray(p + 46, p + 46 + nameLen).toString('utf8');
      entries.push({ name, method, crc, compressedSize, size, localOffset, isDir: name.endsWith('/') });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  list() {
    return this.entries.map((e) => ({ name: e.name, size: e.size, compressedSize: e.compressedSize, method: e.method }));
  }

  #dataStart(entry) {
    const header = this.#readRange(entry.localOffset, 30);
    if (header.readUInt32LE(0) !== SIG_LOCAL) throw new Error(`条目 ${entry.name} 的 local header 签名不匹配`);
    return { dataStart: entry.localOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28) };
  }

  /** 读出一条 entry 的全部字节（小文件用）。 */
  read(name) {
    const entry = this.entries.find((e) => e.name === name);
    if (!entry) throw new Error(`ZIP 内没有 ${name}`);
    const { dataStart } = this.#dataStart(entry);
    const raw = this.#readRange(dataStart, entry.compressedSize);
    let body;
    if (entry.method === 0) body = raw;
    else if (entry.method === 8) body = zlib.inflateRawSync(raw);
    else throw new Error(`条目 ${entry.name} 使用了不支持的压缩方法 ${entry.method}`);
    if (entry.crc !== 0 && crc32(body) !== entry.crc) throw new Error(`条目 ${entry.name} CRC 校验失败`);
    return body;
  }

  /** 解压单条到文件：流式解压 + 边解边校验 CRC。 */
  async extractEntry(entry, target) {
    if (entry.compressedSize === 0) {
      fs.writeFileSync(target, Buffer.alloc(0));
      return;
    }
    const { dataStart } = this.#dataStart(entry);
    let seed = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        seed = crc32(chunk, seed);
        cb(null, chunk);
      },
    });
    const stages = [fs.createReadStream(this.filePath, { start: dataStart, end: dataStart + entry.compressedSize - 1 })];
    if (entry.method === 8) stages.push(zlib.createInflateRaw());
    else if (entry.method !== 0) throw new Error(`条目 ${entry.name} 使用了不支持的压缩方法 ${entry.method}`);
    stages.push(meter, fs.createWriteStream(target));
    await pipeline(...stages);
    if (entry.crc !== 0 && seed !== entry.crc) throw new Error(`条目 ${entry.name} CRC 校验失败`);
  }

  /** 解压到目录（逐条流式）。 */
  async extractAll(destDir) {
    const out = [];
    for (const entry of this.entries) {
      const safe = entry.name.replace(/\\/g, '/');
      if (entry.isDir) {
        fs.mkdirSync(path.join(destDir, safe), { recursive: true });
        continue;
      }
      if (safe.split('/').some((seg) => seg === '..')) throw new Error(`ZIP 内含可疑路径：${entry.name}`);
      const target = path.join(destDir, safe);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      await this.extractEntry(entry, target);
      out.push(safe);
    }
    return out;
  }

  close() {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
  }
}

/** 便捷：解压 ZIP 到目录。 */
export async function unzipToDirectory(zipPath, destDir) {
  const reader = new ZipReader(zipPath);
  try {
    return await reader.extractAll(destDir);
  } finally {
    reader.close();
  }
}

/** 便捷：列出 ZIP 内容。 */
export function listZip(zipPath) {
  const reader = new ZipReader(zipPath);
  try {
    return reader.list();
  } finally {
    reader.close();
  }
}
