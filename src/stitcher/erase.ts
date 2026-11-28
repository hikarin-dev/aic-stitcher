import { TILE_SIZE, type Tile } from './mosaic'

export interface EraseStroke {
  points: number[]
  radius: number
}

type TileLookup = (tx: number, ty: number) => Tile | undefined

type Span = [from: number, to: number]

type Coverage = Map<Tile, number[]>

interface Patch {
  tile: Tile
  /** Covered pixels, with everything they held so undo can put it back. */
  index: Uint32Array
  raw32: Uint32Array
  shade: Uint16Array
  lum: Uint8Array
  q: Uint8Array
  n: Uint8Array
  erased: Uint8Array
  /** Empty pixels that were not erased yet: only their erased flag changes. */
  blank: Uint32Array
}

interface PixelCount {
  covered: number
  blank: number
}

const LAYERS = ['raw32', 'shade', 'lum', 'q', 'n'] as const
const BYTES_PER_PIXEL = 14
const BYTES_PER_BLANK = 4
const MAX_HISTORY_BYTES = 256 * 1024 * 1024
const MAX_RADIUS = 10_000
const MAX_COORDINATE = 1_000_000

export const STROKE_TOO_LARGE = 'That stroke covers too much of the map to undo. Zoom in or use a smaller brush.'

export class EraseHistory {
  private steps: Patch[][] = []
  private bytes = 0
  private readonly maxBytes: number
  revision = 0
  trimmed = false

  constructor(maxBytes = MAX_HISTORY_BYTES) {
    this.maxBytes = maxBytes
  }

  get count(): number {
    return this.steps.length
  }

  /** Memory the undo history holds. */
  get size(): number {
    return this.bytes
  }

  /** Throws (with STROKE_TOO_LARGE) for a stroke whose undo data alone would not fit the history. */
  erase(stroke: EraseStroke, tileAt: TileLookup): Tile[] {
    if (!isValid(stroke)) return []
    const covered = [...rasterize(stroke, tileAt)]
    // Counted before anything is allocated, so an oversized stroke costs nothing.
    const counts = covered.map(([tile, ranges]) => countPixels(tile, ranges))
    const bytes = counts.reduce((total, c) => total + c.covered * BYTES_PER_PIXEL + c.blank * BYTES_PER_BLANK, 0)
    if (bytes > this.maxBytes) throw new Error(STROKE_TOO_LARGE)
    const step: Patch[] = []
    covered.forEach(([tile, ranges], k) => {
      const patch = capture(tile, ranges, counts[k])
      if (patch) step.push(patch)
    })
    if (step.length === 0) return []
    this.steps.push(step)
    this.bytes += sizeOf(step)
    this.revision++
    step.forEach(clear)
    while (this.steps.length > 1 && this.bytes > this.maxBytes) {
      this.bytes -= sizeOf(this.steps.shift()!)
      this.trimmed = true
    }
    return step.map((patch) => patch.tile)
  }

  undo(): Tile[] {
    const step = this.steps.pop()
    if (!step) return []
    this.bytes -= sizeOf(step)
    this.revision++
    step.forEach(restore)
    return step.map((patch) => patch.tile)
  }

  undoAll(): Tile[] {
    const tiles = new Set<Tile>()
    while (this.count > 0) for (const tile of this.undo()) tiles.add(tile)
    return [...tiles]
  }

  forget(tiles: Iterable<Tile>): void {
    for (const tile of tiles) tile.erased = undefined
    this.steps = []
    this.bytes = 0
    this.trimmed = false
    this.revision++
  }
}

function isValid({ points, radius }: EraseStroke): boolean {
  return (
    radius > 0 &&
    radius <= MAX_RADIUS &&
    points.length >= 2 &&
    points.length % 2 === 0 &&
    points.every((value) => Math.abs(value) <= MAX_COORDINATE)
  )
}

function sizeOf(step: Patch[]): number {
  return step.reduce(
    (total, patch) => total + patch.index.length * BYTES_PER_PIXEL + patch.blank.length * BYTES_PER_BLANK,
    0,
  )
}

/**
 * Visits the pixels of `ranges` a stroke changes: covered ones, and empty ones not
 * erased yet. Empty pixels already erased stay as they are.
 */
function forEachPixel(tile: Tile, ranges: number[], covered: (i: number) => void, blank: (i: number) => void): void {
  const { q, erased } = tile
  for (let r = 0; r < ranges.length; r += 2) {
    for (let i = ranges[r]; i < ranges[r + 1]; i++) {
      if (q[i] !== 0) covered(i)
      else if (!erased?.[i]) blank(i)
    }
  }
}

function countPixels(tile: Tile, ranges: number[]): PixelCount {
  const count: PixelCount = { covered: 0, blank: 0 }
  forEachPixel(
    tile,
    ranges,
    () => count.covered++,
    () => count.blank++,
  )
  return count
}

function capture(tile: Tile, ranges: number[], count: PixelCount): Patch | null {
  if (count.covered === 0 && count.blank === 0) return null
  const erased = (tile.erased ??= new Uint8Array(TILE_SIZE * TILE_SIZE))
  const n = count.covered
  const patch: Patch = {
    tile,
    index: new Uint32Array(n),
    raw32: new Uint32Array(n),
    shade: new Uint16Array(n),
    lum: new Uint8Array(n),
    q: new Uint8Array(n),
    n: new Uint8Array(n),
    erased: new Uint8Array(n),
    blank: new Uint32Array(count.blank),
  }
  let k = 0
  let b = 0
  forEachPixel(
    tile,
    ranges,
    (i) => {
      patch.index[k] = i
      patch.raw32[k] = tile.raw32[i]
      patch.shade[k] = tile.shade[i]
      patch.lum[k] = tile.lum[i]
      patch.q[k] = tile.q[i]
      patch.n[k] = tile.n[i]
      patch.erased[k] = erased[i]
      k++
    },
    (i) => (patch.blank[b++] = i),
  )
  return patch
}

function clear({ tile, index, blank }: Patch): void {
  for (const layer of LAYERS) for (const i of index) tile[layer][i] = 0
  for (const i of index) tile.erased![i] = 1
  for (const i of blank) tile.erased![i] = 1
}

function restore(patch: Patch): void {
  const { tile, index, blank } = patch
  const { erased } = tile
  if (erased) for (const i of blank) erased[i] = 0
  for (let k = 0; k < index.length; k++) {
    const i = index[k]
    if (erased) erased[i] = patch.erased[k]
    if (tile.q[i] !== 0) continue
    for (const layer of LAYERS) tile[layer][i] = patch[layer][k]
  }
}

function rasterize(stroke: EraseStroke, tileAt: TileLookup): Coverage {
  const covered: Coverage = new Map()
  for (const [y, spans] of strokeRows(stroke)) {
    const ty = Math.floor(y / TILE_SIZE)
    const row = (y - ty * TILE_SIZE) * TILE_SIZE
    for (const [from, to] of spans) {
      for (let tx = Math.floor(from / TILE_SIZE); tx <= Math.floor(to / TILE_SIZE); tx++) {
        const tile = tileAt(tx, ty)
        if (!tile) continue
        const ox = tx * TILE_SIZE
        let ranges = covered.get(tile)
        if (!ranges) covered.set(tile, (ranges = []))
        ranges.push(row + Math.max(from, ox) - ox, row + Math.min(to, ox + TILE_SIZE - 1) - ox + 1)
      }
    }
  }
  return covered
}

function strokeRows({ points, radius }: EraseStroke): Map<number, Span[]> {
  const rows = new Map<number, Span[]>()
  const end = Math.max(2, points.length - 2)
  for (let s = 0; s < end; s += 2) {
    const ax = points[s]
    const ay = points[s + 1]
    const bx = points[s + 2] ?? ax
    const by = points[s + 3] ?? ay
    const bottom = Math.floor(Math.max(ay, by) + radius - 0.5)
    for (let y = Math.ceil(Math.min(ay, by) - radius - 0.5); y <= bottom; y++) {
      const span = capsuleSpan(ax, ay, bx, by, radius, y + 0.5)
      if (!span) continue
      const spans = rows.get(y)
      if (spans) mergeSpan(spans, span)
      else rows.set(y, [span])
    }
  }
  return rows
}

function capsuleSpan(ax: number, ay: number, bx: number, by: number, radius: number, py: number): Span | null {
  let min = Infinity
  let max = -Infinity
  const include = (x: number) => {
    min = Math.min(min, x)
    max = Math.max(max, x)
  }
  const includeCap = (cx: number, cy: number) => {
    const dy = py - cy
    if (Math.abs(dy) > radius) return
    const half = Math.sqrt(radius * radius - dy * dy)
    include(cx - half)
    include(cx + half)
  }
  const includeEdge = (x1: number, y1: number, x2: number, y2: number) => {
    if (y1 === y2 || py < Math.min(y1, y2) || py > Math.max(y1, y2)) return
    include(x1 + ((py - y1) / (y2 - y1)) * (x2 - x1))
  }
  includeCap(ax, ay)
  includeCap(bx, by)
  const length = Math.hypot(bx - ax, by - ay)
  if (length > 0) {
    const nx = (-(by - ay) / length) * radius
    const ny = ((bx - ax) / length) * radius
    includeEdge(ax + nx, ay + ny, bx + nx, by + ny)
    includeEdge(ax - nx, ay - ny, bx - nx, by - ny)
    includeEdge(ax + nx, ay + ny, ax - nx, ay - ny)
    includeEdge(bx + nx, by + ny, bx - nx, by - ny)
  }
  const from = Math.ceil(min - 0.5)
  const to = Math.floor(max - 0.5)
  return from <= to ? [from, to] : null
}

function mergeSpan(spans: Span[], [from, to]: Span): void {
  for (let i = spans.length - 1; i >= 0; i--) {
    const [start, end] = spans[i]
    if (end < from - 1 || start > to + 1) continue
    from = Math.min(from, start)
    to = Math.max(to, end)
    spans.splice(i, 1)
  }
  spans.push([from, to])
}
