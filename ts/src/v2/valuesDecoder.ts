import { readVarint02 } from "../codecs/varint.ts";
import { decodeZigZagInt32Value } from "../codecs/zigZag.ts";
import type IntWrapper from "../decoding/intWrapper.ts";
import type BitVector from "../vector/flat/bitVector.ts";
import {
    type ColumnEncoding02,
    DataType02,
    dataStreamFamily02,
    type DictStrings02,
    type LeafDataType02,
    type ScalarDataType02,
    type Strings02,
    type Values02,
} from "./columns.ts";
import {
    decodeBoolValues02,
    decodeI32Stream02,
    decodeStream02,
    decodeStreamHeader02,
    decodeStreamPayload02,
    decodeStrStream02,
    decodeU32Stream02,
    decodeU8Stream02,
    Logical02,
    type PendingStream02,
    type Physical02,
    type Stream02,
    type StreamHeader02,
    StreamFamily02,
    StrLayout02,
} from "./streamDecoder.ts";

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Reads the streams that hold `count` values of `type` and moves `offset` past them.
 * `countImplied` is `false` at or below a list, where the leading stream must carry the count itself.
 * `what` names the holder of the values in errors, and `encoding` gets the physical encoding of each `Int32` stream.
 */
export function decodeValues02(
    data: Uint8Array,
    offset: IntWrapper,
    type: LeafDataType02,
    count: number,
    countImplied: boolean,
    what: string,
    encoding: ColumnEncoding02,
): Values02<LeafDataType02> {
    return type === DataType02.String
        ? { type, values: decodeStrings(data, offset, count, countImplied, what, encoding) }
        : decodeScalars(data, offset, type, count, countImplied, what, encoding);
}

/** Reads one data stream, checking its count before its payload and zigzag-decoding the signed types. */
function decodeScalars(
    data: Uint8Array,
    offset: IntWrapper,
    type: ScalarDataType02,
    count: number,
    countImplied: boolean,
    what: string,
    encoding: ColumnEncoding02,
): Values02<ScalarDataType02> {
    const family = dataStreamFamily02(type);
    const pending = decodeCountedHeader02(data, offset, family, count, countImplied, `data stream of ${what}`);
    if (type === DataType02.Bool) {
        // A Bool payload has no byte length, so it is decoded in the walk that finds its end.
        return { type, values: decodeBoolValues02(data, offset, pending) };
    }
    const stream = decodeStreamPayload02(data, offset, pending);
    switch (type) {
        case DataType02.Id:
        case DataType02.UInt32:
            return { type, values: decodeAndRecordU32(stream, encoding) };
        case DataType02.Int32:
            encoding.push(writtenBackAs(stream.header));
            return { type, values: decodeI32Stream02(stream) };
        case DataType02.UInt8:
            return { type, values: decodeU8Stream02(stream) };
        case DataType02.Int8:
            // A byte zigzag-decodes to -128..=127, so every value fits.
            return { type, values: Int8Array.from(decodeU8Stream02(stream), decodeZigZagInt32Value) };
    }
}

/** Reads the lengths stream of `count` lists, which must carry its count. */
export function decodeLengths02(
    data: Uint8Array,
    offset: IntWrapper,
    count: number,
    what: string,
    encoding: ColumnEncoding02,
): Uint32Array {
    const streamName = `lengths stream of ${what}`;
    const pending = decodeCountedHeader02(data, offset, StreamFamily02.Int32, count, false, streamName);
    return decodeAndRecordU32(decodeStreamPayload02(data, offset, pending), encoding);
}

/** Reads a stream header and checks its count, so that nothing is allocated or walked for the count a tile claims. */
export function decodeCountedHeader02(
    data: Uint8Array,
    offset: IntWrapper,
    family: StreamFamily02,
    count: number,
    countImplied: boolean,
    streamName: string,
    source = "its presence implies",
): PendingStream02 {
    const pending = decodeStreamHeader02(data, offset, family, countImplied ? count : null);
    const { numValues } = pending.header;
    if (numValues !== count) {
        throw new Error(`The v2 ${streamName} has an explicit count of ${numValues}, but ${source} ${count}`);
    }
    return pending;
}

/** Decodes an `Int32` stream and adds how it was stored to `encoding`. */
export function decodeAndRecordU32(stream: Stream02, encoding: ColumnEncoding02): Uint32Array {
    encoding.push(writtenBackAs(stream.header));
    return decodeU32Stream02(stream);
}

/**
 * The physical encoding that writes a stream back as it was stored, or `null` when the encoder cannot yet.
 * It writes logical None only, so that a stream stored any other way would come back as different bytes.
 */
function writtenBackAs(header: StreamHeader02): Physical02 | null {
    return header.logical === Logical02.None ? header.physical : null;
}

/**
 * Reads the stream set of `count` strings.
 * Only the Plain and Dict layouts are supported so far.
 */
function decodeStrings(
    data: Uint8Array,
    offset: IntWrapper,
    count: number,
    countImplied: boolean,
    what: string,
    encoding: ColumnEncoding02,
): Strings02 | DictStrings02 {
    const leading = decodeStrStream02(data, offset, countImplied ? count : null);
    if (leading.layout !== StrLayout02.Plain && leading.layout !== StrLayout02.Dict) {
        throw new Error(`The v2 ${StrLayout02[leading.layout]} string layout is not supported yet`);
    }
    const plain = leading.layout === StrLayout02.Plain;
    // A dictionary's lengths number its distinct strings, and imply as many as there are codes.
    const lengthsStream = plain
        ? leading
        : decodeStream02(data, offset, StreamFamily02.Int32, leading.header.numValues);
    const blob = decodeStream02(data, offset, StreamFamily02.Bytes, null);
    const frontCoded = blob.header.logical === Logical02.FrontCoded;
    // Checked before decoding, since a decoder allocates for the count the tile claims.
    // Front coding stores two lengths per string.
    const leadingCount = plain && frontCoded ? 2 * count : count;
    if (leading.header.numValues !== leadingCount) {
        throw new Error(
            `The v2 ${plain ? "lengths" : "codes"} stream of ${what} has an explicit count of ${leading.header.numValues}, but its presence implies ${leadingCount}`,
        );
    }
    // The leading stream is recorded first, as the encoder writes it first.
    // It writes a raw blob, so it cannot write back the two lengths per string of a front-coded one either.
    const leadingWords = decodeU32Stream02(leading);
    encoding.push(plain && frontCoded ? null : writtenBackAs(leading.header));
    const lengths = plain ? leadingWords : decodeAndRecordU32(lengthsStream, encoding);
    const whole = frontCoded ? decodeFrontCoded02(lengths, blob.payload, what) : { lengths, bytes: blob.payload };
    // Bytes past the last string are allowed, so they are dropped here, after being checked as UTF-8.
    const strings = {
        lengths: whole.lengths,
        bytes: whole.bytes.subarray(0, checkStrings02(whole.lengths, whole.bytes, what)),
    };
    if (plain) {
        return strings;
    }
    const size = strings.lengths.length;
    for (let i = 0; i < leadingWords.length; i++) {
        if (leadingWords[i] >= size) {
            throw new Error(`Code ${i} of ${what} names string ${leadingWords[i]} of a dictionary of ${size}`);
        }
    }
    return { codes: leadingWords, dictionary: strings };
}

/**
 * Rebuilds front-coded strings: `lengths` holds a shared-prefix length per string, then a suffix length per string,
 * and `suffixes` the suffixes back to back.
 * See https://maplibre.org/maplibre-tile-spec/encodings/#front-coding.
 */
function decodeFrontCoded02(lengths: Uint32Array, suffixes: Uint8Array, what: string): Strings02 {
    if (lengths.length % 2 !== 0) {
        throw new Error(`The front-coded lengths of ${what} number ${lengths.length}, not two per string`);
    }
    const count = lengths.length / 2;
    // The strings are measured before anything is allocated for them, since prefixes repeat bytes the blob holds once.
    let total = 0;
    let previous = 0;
    let suffixEnd = 0;
    for (let i = 0; i < count; i++) {
        const prefix = lengths[i];
        if (prefix > previous) {
            throw new Error(
                `String ${i} of ${what} shares a prefix of ${prefix} bytes with one of ${previous} before it`,
            );
        }
        suffixEnd += lengths[count + i];
        if (suffixEnd > suffixes.length) {
            throw new Error(
                `The suffix of string ${i} of ${what} ends at byte ${suffixEnd}, past the ${suffixes.length}-byte blob`,
            );
        }
        previous = prefix + lengths[count + i];
        total += previous;
    }
    if (suffixEnd !== suffixes.length) {
        throw new Error(
            `The suffixes of ${what} end at byte ${suffixEnd} of a ${suffixes.length}-byte blob, leaving bytes over`,
        );
    }
    const bytes = new Uint8Array(total);
    const entryLengths = new Uint32Array(count);
    let start = 0;
    let previousStart = 0;
    let suffixStart = 0;
    for (let i = 0; i < count; i++) {
        const prefix = lengths[i];
        const suffix = lengths[count + i];
        bytes.copyWithin(start, previousStart, previousStart + prefix);
        bytes.set(suffixes.subarray(suffixStart, suffixStart + suffix), start + prefix);
        suffixStart += suffix;
        entryLengths[i] = prefix + suffix;
        previousStart = start;
        start += prefix + suffix;
    }
    return { lengths: entryLengths, bytes };
}

/**
 * Throws unless `bytes` is valid UTF-8 and every string of `lengths` ends inside it on a character boundary.
 * Returns where the last string ends.
 */
export function checkStrings02(lengths: Uint32Array, bytes: Uint8Array, what: string): number {
    // Browsers validate UTF-8 only by decoding it, and native decoding beats a JS validator, dropped string and all.
    try {
        strictUtf8.decode(bytes);
    } catch {
        throw new Error(`The v2 Values blob of ${what} is not valid UTF-8`);
    }
    let end = 0;
    for (let i = 0; i < lengths.length; i++) {
        end += lengths[i];
        if (end > bytes.length) {
            throw new Error(`String ${i} of ${what} ends at byte ${end}, past the ${bytes.length}-byte Values blob`);
        }
        // A continuation byte follows the last byte of a character only inside a multi-byte one.
        if (end < bytes.length && (bytes[end] & 0xc0) === 0x80) {
            throw new Error(`String ${i} of ${what} ends at byte ${end}, inside a character`);
        }
    }
    return end;
}

/** Reads the name field of `owner`: a varint byte length, then that many bytes of UTF-8. */
export function readName02(data: Uint8Array, offset: IntWrapper, owner: string): string {
    const length = readVarint02(data, offset, `${owner} name length`);
    const start = offset.get();
    const end = start + length;
    if (end > data.length) {
        throw new Error(`The v2 name of ${owner} overruns the data: ${end} > ${data.length}`);
    }
    offset.set(end);
    return decodeName02(data.subarray(start, end), `name of ${owner}`);
}

/** Decodes the bytes of a layer or column name, which must be valid UTF-8. */
export function decodeName02(bytes: Uint8Array, what: string): string {
    try {
        return strictUtf8.decode(bytes);
    } catch {
        throw new Error(`The v2 ${what} is not valid UTF-8`);
    }
}

/** Counts the set bits, without any padding past the vector's size. */
export function countPresent02(bits: BitVector): number {
    let count = 0;
    for (let i = 0; i < bits.size(); i++) {
        if (bits.get(i)) {
            count++;
        }
    }
    return count;
}
