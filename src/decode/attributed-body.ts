// attributedBody is an NSAttributedString archived by NSArchiver ("typedstream").
// We only need its backing string, which is the first NSString in the stream:
//
//   ... "NSString" <class info> 84 01 '+' <length> <UTF-8 bytes> 86 ...
//
// 84 01 '+' declares a one-character type encoding, '+', meaning raw bytes.
// Length is one byte, or 0x81 then a uint16, or 0x82 then a uint32, both
// little-endian. It counts bytes, not characters.

const HEADER = Buffer.from("streamtyped");
const STRING_CLASSES = [
  Buffer.from("NSString"),
  Buffer.from("NSMutableString"),
];
const BYTES_MARKER = Buffer.from([0x84, 0x01, 0x2b]);
/** The marker follows closely; a distant match would be unrelated data. */
const MAX_MARKER_DISTANCE = 64;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Returns the message text, or null if the blob is not in the expected form. */
export function decodeAttributedBody(blob: Uint8Array): string | null {
  const data = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (data.indexOf(HEADER) !== 2) return null;

  const classStarts = STRING_CLASSES.map((name) => data.indexOf(name)).filter(
    (index) => index !== -1,
  );
  if (classStarts.length === 0) return null;
  const classStart = Math.min(...classStarts);

  const marker = data.indexOf(BYTES_MARKER, classStart);
  if (marker === -1 || marker - classStart > MAX_MARKER_DISTANCE) return null;

  let offset = marker + BYTES_MARKER.length;
  if (offset >= data.length) return null;
  let length = data.readUInt8(offset);
  offset += 1;
  if (length === 0x81) {
    if (offset + 2 > data.length) return null;
    length = data.readUInt16LE(offset);
    offset += 2;
  } else if (length === 0x82) {
    if (offset + 4 > data.length) return null;
    length = data.readUInt32LE(offset);
    offset += 4;
  } else if (length >= 0x80) {
    return null;
  }
  if (offset + length > data.length) return null;

  try {
    return utf8.decode(data.subarray(offset, offset + length));
  } catch {
    return null;
  }
}
