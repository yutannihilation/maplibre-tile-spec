import { decodeVarintInt32 } from "../codecs/varint.ts";
import { decodeZigZagInt32 } from "../codecs/zigZag.ts";
import { decodeUint32sLE } from "../decoding/decodingUtils.ts";
import type IntWrapper from "../decoding/intWrapper.ts";

/** The logical encodings of the `Int` stream family, numbered as bits 6-4 of the encoding byte number them. */
export enum IntLogical02 {
    None = 0,
    Delta = 1,
    Rle = 2,
    DeltaRle = 3,
    BitPacked = 4,
    Delta2 = 5,
}

/**
 * How a stream of integer words is stored, bits 3-2 of the encoding byte.
 *
 * `Rle`, `DeltaRle` and `BitPacked` define their own layout and reserve the field as `0`.
 */
export enum IntPhysical02 {
    /** Fixed-width little-endian words whose header has no `byte_length`. Only on logical `None`. */
    NoneWithoutLength = 0,
    /** Fixed-width little-endian words. */
    None = 1,
    Varint = 2,
    FastPfor128 = 3,
}

/** The header of a v2 stream of the `Int` family. */
export interface IntStreamHeader02 {
    logical: IntLogical02;
    /** Only `None`, `Delta` and `Delta2` read this. The other encodings reserve it as `0`, which is not checked yet. */
    physical: IntPhysical02;
    /** How many values the stream decodes to: the header's own count, or the implied one when it has none. */
    numValues: number;
    /** The length of the payload, which follows the header. The buffer is known to hold that many bytes. */
    byteLength: number;
}

// The layout of the encoding byte, which every stream family shares.
export const EXPLICIT_COUNT_BIT = 0x80;
export const LOGICAL_SHIFT = 4;
export const PHYSICAL_SHIFT = 2;
const LOGICAL_MASK = 0x7;
const PHYSICAL_MASK = 0x3;
const EXTENSION_MASK = 0x3;

/**
 * Read the header of an `Int` family stream of 32-bit words from `buffer` at `offset`, and move `offset`
 * to its payload.
 *
 * `impliedCount` is the value count the stream's position implies, used when the header writes none.
 *
 * TODO: a stream of 64-bit words, whose omitted byte length is `numValues * 8`.
 */
export function decodeIntStreamHeader02(
    buffer: Uint8Array,
    offset: IntWrapper,
    impliedCount: number,
): IntStreamHeader02 {
    if (offset.get() >= buffer.length) {
        throw new Error("The v2 integer stream ends before its encoding byte");
    }
    const encodingByte = buffer[offset.increment()];
    const logical: IntLogical02 = (encodingByte >> LOGICAL_SHIFT) & LOGICAL_MASK;
    if (logical > IntLogical02.Delta2) {
        throw new Error(`The v2 Int stream family has no logical encoding ${logical}`);
    }
    const extension = encodingByte & EXTENSION_MASK;
    if (extension !== 0) {
        throw new Error(`The extension bits of a v2 integer stream must be 0, not ${extension}`);
    }
    const physical: IntPhysical02 = (encodingByte >> PHYSICAL_SHIFT) & PHYSICAL_MASK;

    const numValues = encodingByte & EXPLICIT_COUNT_BIT ? decodeVarintInt32(buffer, offset, 1)[0] : impliedCount;
    const omitsByteLength = logical === IntLogical02.None && physical === IntPhysical02.NoneWithoutLength;
    const byteLength = omitsByteLength
        ? numValues * Uint32Array.BYTES_PER_ELEMENT
        : decodeVarintInt32(buffer, offset, 1)[0];

    // The varints above are not bounds-checked, so a header cut short has moved `offset` past the end.
    const left = buffer.length - offset.get();
    if (left < 0) {
        throw new Error("The v2 integer stream ends inside its header");
    }
    if (byteLength > left) {
        throw new Error(
            `A v2 integer stream of ${numValues} values needs ${byteLength} bytes, but only ${left} are left`,
        );
    }

    return { logical, physical, numValues, byteLength };
}

/** Read a stream of unsigned 32-bit values from `buffer` at `offset`, and move `offset` past it. */
export function decodeUint32Stream02(buffer: Uint8Array, offset: IntWrapper, impliedCount: number): Uint32Array {
    const { logical, physical, numValues, byteLength } = decodeIntStreamHeader02(buffer, offset, impliedCount);

    // TODO: the other logical encodings.
    if (logical !== IntLogical02.None) {
        throw new Error(`v2 integer streams of logical ${IntLogical02[logical]} are not supported yet`);
    }
    switch (physical) {
        case IntPhysical02.NoneWithoutLength:
        case IntPhysical02.None:
            if (byteLength !== numValues * Uint32Array.BYTES_PER_ELEMENT) {
                throw new Error(`A v2 integer stream of ${numValues} raw words cannot be ${byteLength} bytes long`);
            }
            return decodeUint32sLE(buffer, offset, numValues);
        case IntPhysical02.Varint: {
            const tooShort = () =>
                new Error(`A v2 integer stream of ${numValues} varints does not fit in its ${byteLength} bytes`);
            // A varint is at least one byte, which rules a count out before anything is allocated for it.
            if (numValues > byteLength) {
                throw tooShort();
            }
            const end = offset.get() + byteLength;
            const values = decodeVarintInt32(buffer, offset, numValues);
            if (offset.get() > end) {
                throw tooShort();
            }
            // Bytes the varints leave unread are skipped.
            offset.set(end);
            return values;
        }
        default:
            // TODO: FastPFOR128.
            throw new Error(`v2 integer streams of physical field ${physical} are not supported yet`);
    }
}

/**
 * Read a stream of signed 32-bit values from `buffer` at `offset`, and move `offset` past it.
 *
 * A signed stream stores its values as zigzag words.
 */
export function decodeInt32Stream02(buffer: Uint8Array, offset: IntWrapper, impliedCount: number): Int32Array {
    return decodeZigZagInt32(decodeUint32Stream02(buffer, offset, impliedCount));
}
