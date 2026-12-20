// Bounded, length-delimited protobuf fields shared by PendingAgentMessage
// and the local CortexStep projection. Never decode opaque payloads as JSON.
export function* byteFields(data: Buffer, field: number): Generator<Buffer> {
  let offset = 0;
  function uint() {
    let n = 0;
    for (let shift = 0; shift < 70 && offset < data.length; shift += 7) {
      const b = data[offset++]!;
      n += (b & 127) * 2 ** shift;
      if (b < 128) return n;
    }
    throw Error("Invalid message");
  }
  while (offset < data.length) {
    const tag = uint();
    if (!Number.isSafeInteger(tag) || tag < 8 || tag > 0xffffffff) throw Error("Invalid field");
    switch (tag & 7) {
      case 0: uint(); break;
      case 1: offset += 8; break;
      case 5: offset += 4; break;
      case 2: {
        const size = uint();
        if (size > data.length - offset) throw Error("Truncated message");
        if (tag >>> 3 === field) yield data.subarray(offset, offset + size);
        offset += size;
        break;
      }
      default: throw Error("Invalid wire type");
    }
  }
}

export function bytes(data: Buffer | undefined, field: number): Buffer | undefined {
  if (data) return byteFields(data, field).next().value;
}
