/** Verify local model metadata and payload before interpreting any parameter. */
export function modelPayload(
  bytes: Uint8Array,
  totalBytes: number,
  magic: number,
  fields: readonly number[],
  name: string,
): Uint8Array {
  if (bytes.byteLength !== totalBytes) throw new Error(name + "文件长度错误");
  const size = 4 * (fields.length + 2);
  const header = new DataView(bytes.buffer, bytes.byteOffset, size);
  if (header.getUint32(0) !== magic || fields.some((v, i) => header.getUint32(4 + i * 4, true) !== v)) {
    throw new Error(name + "版本不兼容");
  }
  const data = bytes.subarray(size);
  if (header.getUint32(size - 4, true) !== checksum(data)) throw new Error(name + "校验失败");
  return data;
}

function checksum(bytes: Uint8Array): number {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}
