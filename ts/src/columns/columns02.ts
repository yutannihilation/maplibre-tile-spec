import { readVarint02 } from "../codecs/varint.ts";
import { decodeString } from "../decoding/decodingUtils.ts";
import IntWrapper from "../decoding/intWrapper.ts";
import { unpackNullable } from "../decoding/unpackNullableUtils.ts";
import { type Column02, DataType02, presentBits02, type Strings02 } from "../v2/columns.ts";
import type { Geometry02 } from "../v2/geometryDecoder.ts";
import { decodeLayer02, decodeLayerHeader02, type Layer02 } from "../v2/layerDecoder.ts";
import type BitVector from "../vector/flat/bitVector.ts";
import type {
    DecodeTileColumnsOptions,
    MltColumn,
    MltColumnLayer,
    MltColumnTile,
    MltGeometryColumns,
    MltNamedColumn,
} from "./columnTypes.ts";

const TAG_V1 = 1;
const TAG_V2 = 2;

/**
 * Decodes the v2 layers of a tile into typed arrays.
 *
 * Experimental: v2 is still changing, and a layer that uses a part of it this decoder does not read yet throws.
 * A v1 layer throws too, unless `options.layers` leaves it out, so that a tile never looks emptier than it is.
 * The arrays returned are the caller's own: none is a view into `data`.
 */
export function decodeTileColumns02(data: Uint8Array, options: DecodeTileColumnsOptions = {}): MltColumnTile {
    const layers: MltColumnLayer[] = [];
    const offset = new IntWrapper(0);
    while (offset.get() < data.length) {
        const blockLength = readVarint02(data, offset, "block length");
        const blockEnd = offset.get() + blockLength;
        if (blockEnd > data.length) {
            throw new Error(`Block overruns tile: ${blockEnd} > ${data.length}`);
        }
        const tag = readVarint02(data, offset, "block tag");
        if (tag === TAG_V1) {
            // A v1 layer starts with its name, which is enough to tell whether the caller asked for it.
            const nameLength = readVarint02(data, offset, "v1 layer name length");
            const name = decodeString(data, offset.get(), Math.min(offset.get() + nameLength, blockEnd));
            if (options.layers === undefined || options.layers.includes(name)) {
                throw new Error(`Layer "${name}" is a v1 layer, and decodeTileColumns02 reads v2 layers only`);
            }
        }
        if (tag === TAG_V2) {
            const body = data.subarray(offset.get(), blockEnd);
            if (options.layers === undefined || options.layers.includes(decodeLayerHeader02(body).header.name)) {
                layers.push(layerColumns(decodeLayer02(body), options));
            }
        }
        offset.set(blockEnd);
    }
    return { layers };
}

function layerColumns(layer: Layer02, options: DecodeTileColumnsOptions): MltColumnLayer {
    const { name, extent, featureCount } = layer.header;
    const wanted = options.properties?.get(name);
    const properties: MltNamedColumn[] = [];
    let ids: MltColumn<Float64Array> | undefined;
    for (const column of layer.columns) {
        const bits = presentBits02(column.presence, layer.sharedPresence);
        const present = bits === null ? undefined : presentBytes(bits, featureCount);
        if (column.type === DataType02.Id) {
            ids = { values: Float64Array.from(unpackNullable(column.values, bits, 0)), present };
        } else if (wanted === undefined || wanted.includes(column.name)) {
            properties.push(propertyColumn(column, bits, present, featureCount, options.stringCodes === true));
        }
    }
    return { name, extent, version: 2, featureCount, geometry: geometryColumns(layer.geometry), ids, properties };
}

function geometryColumns({ types, vertices, zAxis, ...offsets }: Geometry02): MltGeometryColumns {
    const outlines = { types, vertices, layout: "outlines", ...offsets } as const;
    return zAxis === null
        ? { ...outlines, dimension: 2 }
        : { ...outlines, dimension: 3, zStep: zAxis.zStep, heightMode: zAxis.ground ? "ground" : "absolute" };
}

/** A column with one entry per feature. A feature without a value holds `0` or `""`, which its `present` bit marks. */
function propertyColumn(
    column: Exclude<Column02, { type: DataType02.Id }>,
    bits: BitVector | null,
    present: Uint8Array | undefined,
    featureCount: number,
    stringCodes: boolean,
): MltNamedColumn {
    const { name } = column;
    switch (column.type) {
        case DataType02.Bool: {
            const values = new Uint8Array(featureCount);
            for (let feature = 0, value = 0; feature < featureCount; feature++) {
                if (bits === null || bits.get(feature)) {
                    values[feature] = column.values.getInt(value++);
                }
            }
            return { name, type: "bool", values, present };
        }
        case DataType02.Int8:
            return { name, type: "i8", values: unpackNullable(column.values, bits, 0), present };
        case DataType02.UInt8:
            return { name, type: "u8", values: unpackNullable(column.values, bits, 0), present };
        case DataType02.Int32:
            return { name, type: "i32", values: unpackNullable(column.values, bits, 0), present };
        case DataType02.UInt32:
            return { name, type: "u32", values: unpackNullable(column.values, bits, 0), present };
        case DataType02.String: {
            const stored = column.values;
            if (!("codes" in stored)) {
                return { name, type: "string", values: perFeature(strings(stored), bits, featureCount), present };
            }
            const dictionary = strings(stored.dictionary);
            if (stringCodes) {
                return { name, type: "string", codes: unpackNullable(stored.codes, bits, 0), dictionary, present };
            }
            const values = Array.from(stored.codes, (code) => dictionary[code]);
            return { name, type: "string", values: perFeature(values, bits, featureCount), present };
        }
        case DataType02.Struct:
        case DataType02.List:
            throw new Error(`Column "${name}" is nested, which decodeTileColumns02 does not support yet`);
    }
}

/**
 * The first `featureCount` bits of `bits` in bytes of their own, with the padding bits of the last byte cleared.
 * `undefined` when every bit is set, as the column contract leaves `present` out then.
 */
function presentBytes(bits: BitVector, featureCount: number): Uint8Array | undefined {
    const present = bits.getBuffer().slice(0, Math.ceil(featureCount / 8));
    const lastMask = featureCount % 8 === 0 ? 0xff : 0xff >> (8 - (featureCount % 8));
    if (present.length > 0) {
        present[present.length - 1] &= lastMask;
    }
    const full = present.every((byte, i) => byte === (i === present.length - 1 ? lastMask : 0xff));
    return full ? undefined : present;
}

function strings({ lengths, bytes }: Strings02): string[] {
    const values = new Array<string>(lengths.length);
    let start = 0;
    for (let i = 0; i < lengths.length; i++) {
        values[i] = decodeString(bytes, start, start + lengths[i]);
        start += lengths[i];
    }
    return values;
}

/** Spreads one string per feature with a value over all features, leaving `""` for the others. */
function perFeature(values: string[], bits: BitVector | null, featureCount: number): string[] {
    if (bits === null) {
        return values;
    }
    const spread = new Array<string>(featureCount).fill("");
    for (let feature = 0, value = 0; feature < featureCount; feature++) {
        if (bits.get(feature)) {
            spread[feature] = values[value++];
        }
    }
    return spread;
}
