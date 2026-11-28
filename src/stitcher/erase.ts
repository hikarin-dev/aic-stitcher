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
  index: Uint32Array
  raw32: Uint32Array
  shade: Uint16Array
  lum: Uint8Array
  q: Uint8Array
  n: Uint8Array
  erased: Uint8Array
}

const LAYERS = ['raw32', 'shade', 'lum', 'q', 'n'] as const
const BYTES_PER_PIXEL = 14
const MAX_HISTORY_BYTES = 256 * 1024 * 1024
const MAX_RADIUS = 10_000
const MAX_COORDINATE = 1_000_000

export class EraseHistory {
  private steps: Patch[][] = []
  private bytes = 0
  revision = 0
  trimmed = false

  get count(): number {
    return this.steps.length
  }

  erase(stroke: EraseStroke, tileAt: TileLookup): Tile[] {
    if (!isValid(stroke)) return []
    const step: Patch[] = []
    for (const [tile, ranges] of rasterize(stroke, tileAt)) {
      const patch = capture(tile, ranges)
      if (patch) step.push(patch)
    }
    if (step.length === 0) return []
    this.steps.push(step)
    this.bytes += sizeOf(step)
    this.revision++
    step.forEach(clear)
    while (this.steps.length > 1 && this.bytes > MAX_HISTORY_BYTES) {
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
  return step.reduce((total, patch) => total + patch.index.length * BYTES_PER_PIXEL, 0)
}

function capture(tile: Tile, ranges: number[]): Patch | null {
  const erased = (tile.erased ??= new Uint8Array(TILE_SIZE * TILE_SIZE))
  const forEachPending = (visit: (i: number) => void) => {
    for (let r = 0; r < ranges.length; r += 2) {
      for (let i = ranges[r]; i < ranges[r + 1]; i++) if (tile.q[i] !== 0 || !erased[i]) visit(i)
    }
  }
  let count = 0
  forEachPending(() => count++)
  if (count === 0) return null
  const index = new Uint32Array(count)
  let next = 0
  forEachPending((i) => (index[next++] = i))
  const patch: Patch = {
    tile,
    index,
    raw32: new Uint32Array(count),
    shade: new Uint16Array(count),
    lum: new Uint8Array(count),
    q: new Uint8Array(count),
    n: new Uint8Array(count),
    erased: new Uint8Array(count),
  }
  for (let k = 0; k < count; k++) {
    const i = index[k]
    patch.raw32[k] = tile.raw32[i]
    patch.shade[k] = tile.shade[i]
    patch.lum[k] = tile.lum[i]
    patch.q[k] = tile.q[i]
    patch.n[k] = tile.n[i]
    patch.erased[k] = erased[i]
  }
  return patch
}

function clear({ tile, index }: Patch): void {
  for (const layer of LAYERS) for (const i of index) tile[layer][i] = 0
  for (const i of index) tile.erased![i] = 1
}

function restore(patch: Patch): void {
  const { tile, index } = patch
  for (let k = 0; k < index.length; k++) {
    const i = index[k]
    if (tile.erased) tile.erased[i] = patch.erased[k]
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
