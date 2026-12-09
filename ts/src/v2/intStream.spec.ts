import { describe, expect, it } from "vitest";
import IntWrapper from "../decoding/intWrapper.ts";
import {
    decodeInt32Stream02,
    decodeUint32Stream02,
    IntLogical02,
    IntPhysical02,
    LOGICAL_SHIFT,
    PHYSICAL_SHIFT,
} from "./intStream.ts";
import { encodeInt32Stream02, encodeUint32Stream02 } from "./intStreamEncoder.ts";

describe("v2 integer stream", () => {
    it("decodes little-endian words from literal bytes", () => {
        // Encoding byte 0x00: no explicit count, logical None, physical 00. Neither a count nor a byte length follows.
        const bytes = new Uint8Array([0x00, 0x04, 0x03, 0x02, 0x01, 0x08, 0x07, 0x06, 0x05]);
        const offset = new IntWrapper(0);

        const values = decodeUint32Stream02(bytes, offset, 2);

        expect(values).toEqual(new Uint32Array([0x01020304, 0x05060708]));
        expect(offset.get()).toBe(bytes.length);
    });

    it("round-trips unsigned values without a byte length", () => {
        const values = new Uint32Array([0, 1, 0xffffffff]);
        const bytes = encodeUint32Stream02(values, values.length, IntPhysical02.NoneWithoutLength);

        expect(decodeUint32Stream02(bytes, new IntWrapper(0), values.length)).toEqual(values);
    });

    it("round-trips unsigned values with a byte length", () => {
        const values = new Uint32Array([0, 1, 0xffffffff]);
        const bytes = encodeUint32Stream02(values, values.length, IntPhysical02.None);

        // The encoding byte names physical 01, and the byte length of three words follows it.
        expect(Array.from(bytes.subarray(0, 2))).toEqual([IntPhysical02.None << PHYSICAL_SHIFT, 12]);
        expect(decodeUint32Stream02(bytes, new IntWrapper(0), values.length)).toEqual(values);
    });

    it("round-trips signed values as zigzag words", () => {
        const values = new Int32Array([0, -1, 1, -2147483648, 2147483647]);
        const bytes = encodeInt32Stream02(values, values.length, IntPhysical02.NoneWithoutLength);

        // Read as unsigned, the same stream gives the zigzag words.
        expect(decodeUint32Stream02(bytes, new IntWrapper(0), values.length)).toEqual(
            new Uint32Array([0, 1, 2, 0xffffffff, 0xfffffffe]),
        );
        expect(decodeInt32Stream02(bytes, new IntWrapper(0), values.length)).toEqual(values);
    });

    it("round-trips unsigned values as varints", () => {
        const values = new Uint32Array([0, 127, 128, 0xffffffff]);
        const bytes = encodeUint32Stream02(values, values.length, IntPhysical02.Varint);

        // The encoding byte names physical 10, and the byte length of 1 + 1 + 2 + 5 varint bytes follows it.
        expect(Array.from(bytes.subarray(0, 2))).toEqual([IntPhysical02.Varint << PHYSICAL_SHIFT, 9]);
        expect(decodeUint32Stream02(bytes, new IntWrapper(0), values.length)).toEqual(values);
    });

    it("round-trips signed values as zigzag varints", () => {
        const values = new Int32Array([0, -1, 1, -2147483648, 2147483647]);
        const bytes = encodeInt32Stream02(values, values.length, IntPhysical02.Varint);

        // Read as unsigned, the same stream gives the zigzag words.
        expect(decodeUint32Stream02(bytes, new IntWrapper(0), values.length)).toEqual(
            new Uint32Array([0, 1, 2, 0xffffffff, 0xfffffffe]),
        );
        expect(decodeInt32Stream02(bytes, new IntWrapper(0), values.length)).toEqual(values);
    });

    it("rejects a logical encoding the Int family does not have", () => {
        const bytes = new Uint8Array([6 << LOGICAL_SHIFT]);

        expect(() => decodeUint32Stream02(bytes, new IntWrapper(0), 0)).toThrow(/no logical encoding 6/);
    });

    it("rejects an encoding that is not supported yet", () => {
        // Delta over varint, then a byte length of 1 and a payload of one varint.
        const bytes = new Uint8Array([
            (IntLogical02.Delta << LOGICAL_SHIFT) | (IntPhysical02.Varint << PHYSICAL_SHIFT),
            1,
            0,
        ]);

        expect(() => decodeUint32Stream02(bytes, new IntWrapper(0), 1)).toThrow(/not supported yet/);
    });

    it("rejects a payload that ends before its last value", () => {
        const bytes = new Uint8Array([0x00, 0x04, 0x03, 0x02, 0x01]);

        expect(() => decodeUint32Stream02(bytes, new IntWrapper(0), 2)).toThrow(/needs 8 bytes, but only 4 are left/);
    });
});
