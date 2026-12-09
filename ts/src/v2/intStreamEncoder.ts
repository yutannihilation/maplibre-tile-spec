import { encodeVarintInt32, encodeVarintInt32Value } from "../codecs/varint.ts";
import { encodeZigZagInt32 } from "../codecs/zigZag.ts";
import IntWrapper from "../decoding/intWrapper.ts";
import { concatenateBuffers, encodeUint32sLE } from "../encoding/encodingUtils.ts";
import { EXPLICIT_COUNT_BIT, IntLogical02, IntPhysical02, LOGICAL_SHIFT, PHYSICAL_SHIFT } from "./intStream.ts";

/** The physical encodings this encoder writes. */
export type EncodableIntPhysical02 = Exclude<IntPhysical02, IntPhysical02.FastPfor128>;

const MAX_VARINT32_BYTES = 5;

/**
 * Writes unsigned 32-bit values as a v2 stream of logical `None`.
 *
 * `impliedCount` is the count the decoder will read the stream against, so a count is written only
 * when the stream's own differs.
 */
export function encodeUint32Stream02(
    values: Uint32Array,
    impliedCount: number,
    physical: EncodableIntPhysical02,
): Uint8Array {
    const payload = physical === IntPhysical02.Varint ? encodeVarintInt32(values) : encodeUint32sLE(values);
    const hasExplicitCount = values.length !== impliedCount;

    const header = new Uint8Array(1 + 2 * MAX_VARINT32_BYTES);
    const offset = new IntWrapper(0);
    header[offset.increment()] =
        (hasExplicitCount ? EXPLICIT_COUNT_BIT : 0) |
        (IntLogical02.None << LOGICAL_SHIFT) |
        (physical << PHYSICAL_SHIFT);
    if (hasExplicitCount) {
        encodeVarintInt32Value(values.length, header, offset);
    }
    if (physical !== IntPhysical02.NoneWithoutLength) {
        encodeVarintInt32Value(payload.length, header, offset);
    }

    return concatenateBuffers(header.subarray(0, offset.get()), payload);
}

/** Writes signed 32-bit values as a v2 stream of logical `None`, as {@link encodeUint32Stream02} does. */
export function encodeInt32Stream02(
    values: Int32Array,
    impliedCount: number,
    physical: EncodableIntPhysical02,
): Uint8Array {
    return encodeUint32Stream02(encodeZigZagInt32(values), impliedCount, physical);
}
