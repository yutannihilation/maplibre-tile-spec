import type { MltGeometryColumns, MltNamedColumn } from "./columnTypes.ts";

/**
 * Feature `index`'s value in `column`, or `undefined` when the feature has none.
 * Throws when `index` is not a feature, so that `undefined` only ever means no value.
 */
export function columnValue(column: MltNamedColumn, index: number): string | number | undefined {
    const perFeature = "codes" in column ? column.codes : column.values;
    if (!Number.isInteger(index) || index < 0 || index >= perFeature.length) {
        throw new RangeError(`The column has no feature ${index}`);
    }
    const { present } = column;
    if (present !== undefined && ((present[index >> 3] >> (index & 7)) & 1) === 0) {
        return undefined;
    }
    return "codes" in column ? column.dictionary[column.codes[index]] : column.values[index];
}

/**
 * Where the items of each level of a layer's geometry start, every array with one entry per item, plus one.
 * A geometry is a point, a line or a polygon, and a feature of a single type holds one.
 */
export type MltGeometryStarts = {
    /** Feature `f` has geometries `featureGeometries[f] .. featureGeometries[f + 1]`. */
    readonly featureGeometries: Uint32Array;
    /** Geometry `g` has vertices `geometryVertices[g] .. geometryVertices[g + 1]`. */
    readonly geometryVertices: Uint32Array;
    /** In a layer with rings, geometry `g` has rings `geometryRings[g] .. geometryRings[g + 1]`. */
    readonly geometryRings?: Uint32Array;
    /** In a layer with rings, ring `r` has vertices `ringVertices[r] .. ringVertices[r + 1]`. */
    readonly ringVertices?: Uint32Array;
};

/**
 * The starts of `geometry`'s features, geometries and rings.
 * Stored offset columns are returned as they are, and levels the layer leaves out are filled in.
 * Throws for a layer that stores only triangles, and when the offset levels are inconsistent.
 */
export function geometryStarts(geometry: MltGeometryColumns): MltGeometryStarts {
    if (geometry.layout === "tessPolygons") {
        throw new Error("A tessPolygons layer stores triangles, not runs of vertices");
    }
    const { geometryOffsets, partOffsets, ringOffsets, types, vertices, dimension } = geometry;
    const featureGeometries = checkStarts(
        "featureGeometries",
        geometryOffsets ?? identityStarts(types.length),
        types.length,
    );
    if (vertices.length % dimension !== 0) {
        throw new Error(`The layer has ${vertices.length} vertex words, not a multiple of its dimension ${dimension}`);
    }
    const vertexCount = vertices.length / dimension;
    const geometries = featureGeometries[types.length];
    const parts = partOffsets ?? identityStarts(geometries);
    if (ringOffsets === undefined) {
        return { featureGeometries, geometryVertices: checkStarts("geometryVertices", parts, geometries, vertexCount) };
    }
    const geometryRings = checkStarts("geometryRings", parts, geometries);
    const ringVertices = checkStarts("ringVertices", ringOffsets, geometryRings[geometries], vertexCount);
    // A geometry starts at its first ring's first vertex.
    const geometryVertices = new Uint32Array(geometries + 1);
    for (let g = 0; g <= geometries; g++) {
        geometryVertices[g] = ringVertices[geometryRings[g]];
    }
    return { featureGeometries, geometryVertices, geometryRings, ringVertices };
}

/** `starts` when it holds `count` runs that begin at 0, never go backwards and, with `end`, stop there. */
function checkStarts(name: string, starts: Uint32Array, count: number, end?: number): Uint32Array {
    if (starts.length !== count + 1) {
        throw new Error(`${name} has ${starts.length - 1} items, not ${count}`);
    }
    if (starts[0] !== 0) {
        throw new Error(`${name} starts at ${starts[0]}, not 0`);
    }
    for (let i = 0; i < count; i++) {
        if (starts[i + 1] < starts[i]) {
            throw new Error(`${name} has a run ${starts[i]}..${starts[i + 1]} that ends before it starts`);
        }
    }
    if (end !== undefined && starts[count] !== end) {
        throw new Error(`${name} ends at ${starts[count]}, not ${end}`);
    }
    return starts;
}

function identityStarts(count: number): Uint32Array {
    const starts = new Uint32Array(count + 1);
    for (let i = 0; i <= count; i++) {
        starts[i] = i;
    }
    return starts;
}
