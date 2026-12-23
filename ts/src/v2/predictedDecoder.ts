import { RiceReader } from "../codecs/rice.ts";
import { readVarint02 } from "../codecs/varint.ts";
import { decodeZigZagInt32Value } from "../codecs/zigZag.ts";
import IntWrapper from "../decoding/intWrapper.ts";

/** The guess for the first vertex of a run, bit 0 of the header byte. */
export enum StartGuess02 {
    Previous,
    /** The first vertex of the run before, or the origin for the first run. */
    RunStart,
}

/** The guess for a line part vertex from the third on, bits 1-2 of the header byte. `3` is reserved. */
export enum LineGuess02 {
    Previous,
    ContinuedFromSix,
    ContinuedFromThree,
}

export interface PredictedHeader02 {
    startGuess: StartGuess02;
    lineGuess: LineGuess02;
    copies: boolean;
    lineReferences: boolean;
    /** The bit data pads to a byte before the first vertex of every run and of every point feature. */
    runAligned: boolean;
}

const START_GUESS_BIT = 0x01;
export const LINE_GUESS_SHIFT = 1;
export const COPIES_BIT = 0x08;
export const LINE_REFERENCES_BIT = 0x10;
export const RUN_ALIGNED_BIT = 0x20;
const LINE_GUESS_MASK = 0x3;
const RESERVED_BITS = 0xc0;
const Z_PARAMETER_MASK = 0x0f;
/** Every z residual of the class is `0` and has no codeword. */
const Z_ZERO_BIT = 0x10;
const Z_RESERVED_BITS = 0xe0;
const MAX_DIMENSION = 3;
/** Stands in for a Rice parameter where a class writes no codeword for an axis. */
const NO_CODEWORD = -1;

export enum RunKind02 {
    Line,
    Ring,
}

/** One polygon ring or line part: `length` vertices from vertex `start`. */
export interface Run02 {
    start: number;
    length: number;
    kind: RunKind02;
}

/** The class of a vertex, which picks its Rice parameters. */
export enum VertexClass02 {
    Start,
    Point,
    Ring,
    Corner,
    LineSecond,
    Line,
}

export const VERTEX_CLASS_COUNT = 6;

enum VertexGuess02 {
    Previous,
    RunStart,
    Corner,
    ContinuedEdge,
}

interface VertexPlan02 {
    classes: Uint8Array;
    guesses: Uint8Array;
}

export function decodePredictedHeader02(byte: number): PredictedHeader02 {
    if ((byte & RESERVED_BITS) !== 0) {
        throw new Error(`Predicted header byte 0x${hexByte(byte)} sets the reserved bits 7-6`);
    }
    const lineGuess = (byte >> LINE_GUESS_SHIFT) & LINE_GUESS_MASK;
    if (lineGuess > LineGuess02.ContinuedFromThree) {
        throw new Error(`Predicted header byte 0x${hexByte(byte)} has the reserved line guess 3`);
    }
    return {
        startGuess: byte & START_GUESS_BIT,
        lineGuess,
        copies: (byte & COPIES_BIT) !== 0,
        lineReferences: (byte & LINE_REFERENCES_BIT) !== 0,
        runAligned: (byte & RUN_ALIGNED_BIT) !== 0,
    };
}

export function classifyVertices02(
    runs: readonly Run02[],
    vertexCount: number,
    { startGuess, lineGuess }: Pick<PredictedHeader02, "startGuess" | "lineGuess">,
): VertexPlan02 {
    const classes = new Uint8Array(vertexCount).fill(VertexClass02.Point);
    const guesses = new Uint8Array(vertexCount).fill(VertexGuess02.Previous);
    const startFrom = startGuess === StartGuess02.RunStart ? VertexGuess02.RunStart : VertexGuess02.Previous;
    const continuedFrom = minContinuedLength(lineGuess);
    let end = 0;
    for (const { start, length, kind } of runs) {
        if (start < end) {
            throw new Error(`A run at vertex ${start} starts before the run ahead of it ends at ${end}`);
        }
        if (length === 0) {
            continue;
        }
        end = start + length;
        if (end > vertexCount) {
            throw new Error(`A run of ${length} vertices at vertex ${start} ends past the ${vertexCount} vertices`);
        }
        classes[start] = VertexClass02.Start;
        guesses[start] = startFrom;
        if (kind === RunKind02.Ring) {
            classes.fill(VertexClass02.Ring, start + 1, end);
            if (length === 4) {
                classes[start + 3] = VertexClass02.Corner;
                guesses[start + 3] = VertexGuess02.Corner;
            }
        } else if (length >= 2) {
            classes[start + 1] = VertexClass02.LineSecond;
            classes.fill(VertexClass02.Line, start + 2, end);
            if (length >= continuedFrom) {
                guesses.fill(VertexGuess02.ContinuedEdge, start + 2, end);
            }
        }
    }
    return { classes, guesses };
}

/**
 * Decodes the `vertexCount` vertices of a Predicted payload over `runs`, the rings and line parts of the layer in vertex order.
 * They are interleaved `(x, y)` pairs, or `(x, y, z)` triples with a `dimension` of 3.
 * `pointFeatures` holds the first vertex of every point feature in ascending order, which only run-aligned bit data reads.
 * See https://maplibre.org/maplibre-tile-spec/encodings/#predicted-vertices.
 */
export function decodePredicted02(
    payload: Uint8Array,
    runs: readonly Run02[],
    pointFeatures: ArrayLike<number>,
    vertexCount: number,
    dimension: 2 | 3,
): Int32Array {
    const header = readPredictedHeader02(payload, vertexCount);
    const { classes, guesses } = classifyVertices02(runs, vertexCount, header);
    // The residuals each class still holds: its vertices, less the shared ones.
    const residualsLeft = new Array<number>(VERTEX_CLASS_COUNT).fill(0);
    for (let i = 0; i < vertexCount; i++) {
        residualsLeft[classes[i]]++;
    }

    const shares = header.copies || header.lineReferences;
    const offset = new IntWrapper(1);
    if (shares) {
        for (let c = 0; c < VERTEX_CLASS_COUNT; c++) {
            if (residualsLeft[c] === 0) {
                continue;
            }
            const shared = readVarint02(payload, offset, "shared vertex count");
            if (shared > residualsLeft[c]) {
                throw new Error(
                    `The ${VertexClass02[c]} class shares ${shared} vertices, more than the ${residualsLeft[c]} it has`,
                );
            }
            residualsLeft[c] -= shared;
        }
    }
    const opsLength = header.copies && header.lineReferences ? readVarint02(payload, offset, "copy ops length") : null;
    const riceParameters = new Int8Array(MAX_DIMENSION * VERTEX_CLASS_COUNT);
    let pos = readRiceParameters(payload, offset.get(), residualsLeft, dimension, riceParameters);

    // Without shared vertices the bit data runs to the end; with them, the copy ops and the reference bits follow it.
    let bitDataEnd = payload.length;
    if (shares) {
        offset.set(pos);
        const byteLength = readVarint02(payload, offset, "bit data length");
        pos = offset.get();
        bitDataEnd = pos + byteLength;
        if (bitDataEnd > payload.length) {
            throw new Error(`The ${byteLength} bytes of Predicted bit data run past the payload`);
        }
    }
    const bits = new RiceReader(payload.subarray(pos, bitDataEnd));
    let opsEnd = header.copies ? payload.length : bitDataEnd;
    if (opsLength !== null) {
        opsEnd = bitDataEnd + opsLength;
        if (opsEnd > payload.length) {
            throw new Error(`The ${opsLength} bytes of copy ops run past the Predicted payload`);
        }
    }
    const copier = header.copies ? new Copier02(payload.subarray(bitDataEnd, opsEnd), runs, vertexCount) : null;
    const references = header.lineReferences ? new LineReferences02(payload.subarray(opsEnd)) : null;

    const aligned = header.runAligned ? alignedVertices02(runs, pointFeatures, vertexCount) : null;
    const vertices = new Int32Array(dimension * vertexCount);
    let runStart = -1;
    // The run that holds vertex `i` or comes next, skipping empty ones.
    let r = nextRun(runs, 0);
    for (let i = 0; i < vertexCount; i++) {
        if (aligned?.[i]) {
            bits.align();
        }
        const run = r < runs.length && runs[r].start <= i ? runs[r] : null;
        const last = run !== null && i === run.start + run.length - 1;
        const c = classes[i];
        const at = dimension * i;

        let source = copier === null ? -1 : copier.sourceOf(i);
        if (source < 0 && references?.hasSlots() && run?.kind === RunKind02.Line && (i === run.start || last)) {
            source = references.read();
        }
        if (source >= 0) {
            for (let axis = 0; axis < dimension; axis++) {
                vertices[at + axis] = vertices[dimension * source + axis];
            }
        } else {
            if (residualsLeft[c] === 0) {
                throw new Error(
                    `The ${VertexClass02[c]} class reads more residuals than its shared vertex count leaves`,
                );
            }
            residualsLeft[c]--;
            const guess = guesses[i];
            for (let axis = 0; axis < dimension; axis++) {
                const k = riceParameters[MAX_DIMENSION * c + axis];
                const residual = k === NO_CODEWORD ? 0 : decodeZigZagInt32Value(bits.read(k));
                vertices[at + axis] = guessComponent(vertices, i, guess, runStart, axis, dimension) + residual;
            }
        }
        if (c === VertexClass02.Start) {
            runStart = i;
        }
        if (last) {
            if (run.kind === RunKind02.Line) {
                references?.addPart(run.start, run.length);
            }
            r = nextRun(runs, r + 1);
        }
    }
    bits.finish();
    references?.finish();
    const unread = residualsLeft.findIndex((left) => left > 0);
    if (unread >= 0) {
        throw new Error(
            `The ${VertexClass02[unread]} class leaves ${residualsLeft[unread]} residuals unread, so its shared vertex count is too low`,
        );
    }
    return vertices;
}

/**
 * Reads the Rice parameters of every class that holds a residual from `payload` at `pos`, and returns where they end.
 * `parameters` gets `k` for each class and axis, or {@link NO_CODEWORD} where every z residual is `0`.
 */
function readRiceParameters(
    payload: Uint8Array,
    pos: number,
    residuals: readonly number[],
    dimension: 2 | 3,
    parameters: Int8Array,
): number {
    for (let c = 0; c < VERTEX_CLASS_COUNT; c++) {
        if (residuals[c] === 0) {
            continue;
        }
        if (pos + dimension - 1 > payload.length) {
            throw new Error(
                `The Predicted vertex payload ends before the Rice parameters of the ${VertexClass02[c]} class`,
            );
        }
        parameters[MAX_DIMENSION * c] = payload[pos] & 0xf;
        parameters[MAX_DIMENSION * c + 1] = payload[pos] >> 4;
        pos++;
        if (dimension === 3) {
            const byte = payload[pos++];
            if ((byte & Z_RESERVED_BITS) !== 0) {
                throw new Error(
                    `The z parameter byte 0x${hexByte(byte)} of the ${VertexClass02[c]} class sets the reserved bits 7-5`,
                );
            }
            const k = byte & Z_PARAMETER_MASK;
            const zero = (byte & Z_ZERO_BIT) !== 0;
            if (zero && k !== 0) {
                throw new Error(
                    `The z parameter byte 0x${hexByte(byte)} of the ${VertexClass02[c]} class sets the zero flag with a k of ${k}`,
                );
            }
            parameters[MAX_DIMENSION * c + 2] = zero ? NO_CODEWORD : k;
        }
    }
    return pos;
}

/** The first run from `from` on that holds a vertex, or `runs.length`. */
function nextRun(runs: readonly Run02[], from: number): number {
    let r = from;
    while (r < runs.length && runs[r].length === 0) {
        r++;
    }
    return r;
}

/**
 * Replays the copy ops of a Predicted payload while the vertices are decoded in order.
 * See https://maplibre.org/maplibre-tile-spec/encodings/#vertex-copies.
 */
class Copier02 {
    private readonly offset = new IntWrapper(0);
    /** The start and end of every ring that holds a vertex, in order. */
    private readonly rings: number[] = [];
    /** The first vertex of the op not started yet, or `Infinity` when none is left. */
    private next = Number.POSITIVE_INFINITY;
    private nextDistance = 0;
    private nextBackward = false;
    private nextLength = 0;
    /** The vertices the op in progress has yet to write. */
    private remaining = 0;
    private source = 0;
    private backward = false;
    /** The ring the source walks, with wrap-around, or `-1` when it is in none. */
    private ringStart = -1;
    private ringEnd = -1;

    constructor(
        private readonly ops: Uint8Array,
        runs: readonly Run02[],
        private readonly vertexCount: number,
    ) {
        for (const { start, length, kind } of runs) {
            if (kind === RunKind02.Ring && length > 0) {
                this.rings.push(start, start + length);
            }
        }
        this.readOp(0);
    }

    /** The vertex that vertex `i` copies, or `-1` when no op writes it. */
    sourceOf(i: number): number {
        if (this.remaining === 0) {
            if (i !== this.next) {
                return -1;
            }
            this.start(i);
        }
        const source = this.source;
        if (source < 0 || source >= i) {
            throw new Error(`A copy writes vertex ${i} from vertex ${source}, which is not decoded before it`);
        }
        this.remaining--;
        if (this.remaining > 0) {
            if (this.ringStart < 0) {
                this.source += this.backward ? -1 : 1;
            } else if (this.backward) {
                this.source = source === this.ringStart ? this.ringEnd - 1 : source - 1;
            } else {
                this.source = source + 1 === this.ringEnd ? this.ringStart : source + 1;
            }
        }
        return source;
    }

    private start(i: number): void {
        this.source = i - this.nextDistance;
        this.backward = this.nextBackward;
        this.remaining = this.nextLength;
        this.ringStart = -1;
        // The last ring that starts at or before the source, found by bisection since a layer of polygons has many.
        let low = 0;
        let high = this.rings.length / 2;
        while (low < high) {
            const middle = (low + high) >> 1;
            if (this.rings[2 * middle] <= this.source) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        if (low > 0 && this.source < this.rings[2 * low - 1]) {
            this.ringStart = this.rings[2 * low - 2];
            this.ringEnd = this.rings[2 * low - 1];
        }
        this.readOp(i + this.nextLength);
    }

    /** Reads the op after the one that ends before vertex `end`. */
    private readOp(end: number): void {
        if (this.offset.get() >= this.ops.length) {
            this.next = Number.POSITIVE_INFINITY;
            return;
        }
        const destination = end + readVarint02(this.ops, this.offset, "copy gap");
        const source = readVarint02(this.ops, this.offset, "copy source");
        const length = readVarint02(this.ops, this.offset, "copy length") + 1;
        if (destination + length > this.vertexCount) {
            throw new Error(
                `A copy of ${length} vertices to vertex ${destination} ends past the ${this.vertexCount} vertices`,
            );
        }
        const distance = Math.floor(source / 2);
        const backward = source % 2 === 1;
        if (distance === 0 || distance > destination) {
            throw new Error(`A copy to vertex ${destination} has its source ${distance} vertices before it`);
        }
        if (length === 1 && backward) {
            throw new Error(`The copy of one vertex to vertex ${destination} steps backwards`);
        }
        this.next = destination;
        this.nextDistance = distance;
        this.nextBackward = backward;
        this.nextLength = length;
    }
}

/**
 * Reads the line endpoint references of a Predicted payload while the vertices are decoded in order.
 * See https://maplibre.org/maplibre-tile-spec/encodings/#line-endpoint-references.
 */
class LineReferences02 {
    private bitPos = 0;
    /** The first slot and the first vertex of every line part decoded so far, in pairs. */
    private readonly parts: number[] = [];
    private slots = 0;

    constructor(private readonly data: Uint8Array) {}

    /** Whether an earlier line part holds a vertex an endpoint can refer to. */
    hasSlots(): boolean {
        return this.slots > 0;
    }

    /** The vertex a line part endpoint refers to, or `-1` when its flag is `0`. */
    read(): number {
        if (this.take(1) === 0) {
            return -1;
        }
        const slot = this.take(this.slots <= 1 ? 0 : 32 - Math.clz32(this.slots - 1));
        if (slot >= this.slots) {
            throw new Error(`A line endpoint reference names slot ${slot} of ${this.slots}`);
        }
        let low = 0;
        let high = this.parts.length / 2 - 1;
        while (low < high) {
            const middle = (low + high + 1) >> 1;
            if (this.parts[2 * middle] <= slot) {
                low = middle;
            } else {
                high = middle - 1;
            }
        }
        return this.parts[2 * low + 1] + slot - this.parts[2 * low];
    }

    /** Takes the `length` vertices of the line part at vertex `start` into the slots. */
    addPart(start: number, length: number): void {
        this.parts.push(this.slots, start);
        this.slots += length;
    }

    /** Checks that only zero padding follows the last bit read. */
    finish(): void {
        if (Math.ceil(this.bitPos / 8) !== this.data.length) {
            throw new Error("A whole byte of line endpoint reference bits follows the last reference");
        }
        if ((this.bitPos & 7) !== 0 && (this.data[this.bitPos >> 3] & (0xff >> (this.bitPos & 7))) !== 0) {
            throw new Error("A padding bit of the line endpoint reference bits is set");
        }
    }

    /** Reads `count` bits, most significant first. */
    private take(count: number): number {
        let value = 0;
        for (let n = 0; n < count; n++) {
            const byte = this.bitPos >> 3;
            if (byte >= this.data.length) {
                throw new Error("The line endpoint reference bits end inside a reference");
            }
            value = value * 2 + ((this.data[byte] >> (7 - (this.bitPos & 7))) & 1);
            this.bitPos++;
        }
        return value;
    }
}

/**
 * The guess for component `axis` of vertex `i` of `vertices`, which interleave `dimension` components, wrapped to 32 bits.
 * `runStart` is the first vertex of the latest run before `i`, or `-1` before the first run.
 */
export function guessComponent(
    vertices: Int32Array,
    i: number,
    guess: VertexGuess02,
    runStart: number,
    axis: number,
    dimension: 2 | 3,
): number {
    const previous = i > 0 ? vertices[dimension * (i - 1) + axis] : 0;
    switch (guess) {
        case VertexGuess02.Previous:
            return previous;
        case VertexGuess02.RunStart:
            return runStart < 0 ? 0 : vertices[dimension * runStart + axis];
        case VertexGuess02.Corner:
            return (vertices[dimension * (i - 3) + axis] + previous - vertices[dimension * (i - 2) + axis]) | 0;
        case VertexGuess02.ContinuedEdge:
            return (2 * previous - vertices[dimension * (i - 2) + axis]) | 0;
    }
}

/**
 * Reads the header byte of a Predicted payload and rejects a vertex count the payload is too short for, before anything is allocated for it.
 * A vertex takes at least one bit per axis, or one bit as a line endpoint reference. With copies, a few bytes can hold any number of vertices.
 */
export function readPredictedHeader02(payload: Uint8Array, vertexCount: number): PredictedHeader02 {
    if (payload.length === 0) {
        throw new Error("A Predicted vertex payload has no header byte");
    }
    const header = decodePredictedHeader02(payload[0]);
    const maxVertices = (header.lineReferences ? 8 : 4) * Math.max(payload.length - 1, 0);
    if (!header.copies && vertexCount > maxVertices) {
        throw new Error(`A Predicted payload of ${payload.length} bytes cannot hold ${vertexCount} vertices`);
    }
    return header;
}

/**
 * Marks the vertices run-aligned bit data pads before: the first of every run, and the first of every point feature.
 * A point feature start inside a run or past the last vertex comes only from malformed topology, and pads nothing.
 */
export function alignedVertices02(
    runs: readonly Run02[],
    pointFeatures: ArrayLike<number>,
    vertexCount: number,
): Uint8Array {
    const aligned = new Uint8Array(vertexCount);
    const inRun = new Uint8Array(vertexCount);
    for (const { start, length } of runs) {
        if (length > 0) {
            aligned[start] = 1;
            inRun.fill(1, start, start + length);
        }
    }
    for (let f = 0; f < pointFeatures.length; f++) {
        const start = pointFeatures[f];
        if (start < vertexCount && !inRun[start]) {
            aligned[start] = 1;
        }
    }
    return aligned;
}

function minContinuedLength(lineGuess: LineGuess02): number {
    switch (lineGuess) {
        case LineGuess02.Previous:
            return Number.POSITIVE_INFINITY;
        case LineGuess02.ContinuedFromSix:
            return 6;
        case LineGuess02.ContinuedFromThree:
            return 3;
    }
}

function hexByte(byte: number): string {
    return byte.toString(16).padStart(2, "0");
}
