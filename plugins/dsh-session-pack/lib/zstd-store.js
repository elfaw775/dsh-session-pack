/**
 * 最小化 zstd 编码器：只写「Raw block」（不压缩），用于在不具备 zstd 压缩能力的
 * 运行环境里生成**格式合法**的 `.zstd` 会话日志（例如改写会话头里的 cwd 之后）。
 *
 * 帧格式（RFC 8878）：
 *   magic(4) + Frame_Header_Descriptor(1) + Frame_Content_Size(4) + blocks...
 * 这里固定 Single_Segment=1、FCS_flag=2，因此不需要 Window Descriptor，
 * 内容长度精确写 4 字节，块类型为 Raw(0)，每块 ≤ 128 KiB。
 *
 * 解码端（Node 的 zstd 解压器、DSH 的日志读取器）对 Raw block 完全兼容，
 * 只是没有压缩收益：体积会变大，但数据与记录边界不变。
 */

const MAGIC = 0xfd2fb528;
const MAX_RAW_BLOCK = 128 * 1024;

/**
 * 用 Raw block 把一段文本编码成单个 zstd 帧。
 * @param {Buffer} input - 待编码内容
 * @returns {Buffer} 合法的单帧 zstd 数据（未压缩）
 */
export function zstdStore(input) {
  const body = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const blocks = Math.max(1, Math.ceil(body.length / MAX_RAW_BLOCK));

  const header = Buffer.alloc(9);
  header.writeUInt32LE(MAGIC, 0);
  // FCS_flag=2 (bit7-6 = 10), Single_Segment=1 (bit5), checksum=0, dictID=0
  header.writeUInt8(0b10100000, 4);
  header.writeUInt32LE(body.length, 5);

  const chunks = [header];
  for (let i = 0; i < blocks; i++) {
    const start = i * MAX_RAW_BLOCK;
    const slice = body.subarray(start, Math.min(start + MAX_RAW_BLOCK, body.length));
    const isLast = i === blocks - 1;
    const blockHeader = Buffer.alloc(3);
    const value = (slice.length << 3) | (0 << 1) | (isLast ? 1 : 0);
    blockHeader.writeUIntLE(value, 0, 3);
    chunks.push(blockHeader, slice);
  }
  return Buffer.concat(chunks);
}
