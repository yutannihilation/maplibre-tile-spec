import { unpackNullable, unpackNullableBoolean } from "../decoding/unpackNullableUtils.ts";
import FeatureTable from "../vector/featureTable.ts";
import BitVector from "../vector/flat/bitVector.ts";
import { BooleanFlatVector } from "../vector/flat/booleanFlatVector.ts";
import { Int32FlatVector } from "../vector/flat/int32FlatVector.ts";
import { ObjectFlatVector } from "../vector/flat/objectFlatVector.ts";
import { StringFlatVector } from "../vector/flat/stringFlatVector.ts";
import { createFlatGeometryVector } from "../vector/geometry/geometryVector.ts";
import type { IdVector } from "../vector/idVector.ts";
import type Vector from "../vector/vector.ts";
import {
    type Column02,
    type ColumnType02,
    DataType02,
    type DictStrings02,
    presentBits02,
    type Strings02,
} from "./columns.ts";
import type { Layer02 } from "./layerDecoder.ts";
import { toFeatureValues02 } from "./nestedDecoder.ts";

/**
 * Turns a decoded v2 layer into the table that v1 layers decode to.
 * A column holds only the values present, and a vector has a slot for every feature, so nullable columns are expanded.
 */
export function toFeatureTable02({ header, sharedPresence, geometry, columns }: Layer02): FeatureTable {
    if (geometry.zAxis !== null) {
        throw new Error("A v2 layer with (x, y, z) vertices as a FeatureTable is not supported yet");
    }
    const types = new Uint32Array(geometry.types);
    const geometryVector = createFlatGeometryVector(types, geometry, undefined, geometry.vertices);
    let ids: IdVector | undefined;
    const properties: Vector[] = [];
    for (const column of columns) {
        const present = presentBits02(column.presence, sharedPresence);
        if (column.type === DataType02.Id) {
            const values = unpackNullable(column.values, present, 0);
            ids = new Int32FlatVector(column.name, values, present ?? header.featureCount);
        } else {
            properties.push(toPropertyVector(column, present, header.featureCount));
        }
    }
    return new FeatureTable(header.name, geometryVector, ids, properties, header.extent);
}

function toPropertyVector(
    column: Column02<Exclude<ColumnType02, DataType02.Id>>,
    present: BitVector | null,
    featureCount: number,
): Vector {
    const { name } = column;
    const sizeOrPresence = present ?? featureCount;
    switch (column.type) {
        case DataType02.Bool: {
            const bits = unpackNullableBoolean(column.values.getBuffer(), column.values.size(), present);
            return new BooleanFlatVector(name, new BitVector(bits, featureCount), sizeOrPresence);
        }
        case DataType02.Int8:
            return new Int32FlatVector(name, unpackNullable(new Int32Array(column.values), present, 0), sizeOrPresence);
        case DataType02.UInt8:
            return new Int32FlatVector(
                name,
                unpackNullable(new Uint32Array(column.values), present, 0),
                sizeOrPresence,
            );
        case DataType02.Int32:
        case DataType02.UInt32:
            return new Int32FlatVector(name, unpackNullable(column.values, present, 0), sizeOrPresence);
        case DataType02.String:
            return toStringVector(name, column.values, present);
        case DataType02.Struct:
        case DataType02.List:
            return new ObjectFlatVector(name, toFeatureValues02(column, present ?? undefined), present ?? undefined);
    }
}

/** A feature without a value gets an empty string, hidden by its presence bit. */
function toStringVector(name: string, strings: Strings02 | DictStrings02, present: BitVector | null): StringFlatVector {
    const { lengths, bytes } = "codes" in strings ? spellOut(strings) : strings;
    return new StringFlatVector(
        name,
        lengthsToOffsets(unpackNullable(lengths, present, 0)),
        bytes,
        present ?? undefined,
    );
}

/** The strings that the codes name in the dictionary, back to back. */
function spellOut({ codes, dictionary }: DictStrings02): Strings02 {
    const starts = lengthsToOffsets(dictionary.lengths);
    const lengths = codes.map((code) => dictionary.lengths[code]);
    const bytes = new Uint8Array(lengths.reduce((sum, length) => sum + length, 0));
    let end = 0;
    for (const code of codes) {
        bytes.set(dictionary.bytes.subarray(starts[code], starts[code + 1]), end);
        end += dictionary.lengths[code];
    }
    return { lengths, bytes };
}

/** Where each run of the given lengths starts, and where the last one ends. */
function lengthsToOffsets(lengths: Uint32Array): Uint32Array {
    const offsets = new Uint32Array(lengths.length + 1);
    for (let i = 0; i < lengths.length; i++) {
        offsets[i + 1] = offsets[i] + lengths[i];
    }
    return offsets;
}
