import { TILE_SIZE, type Tile } from './mosaic'

export interface EraseStroke {
  points: number[]
  radius: number
}

interface ErasedPixels {
  tile: Tile
  index: Uint32Array
  raw32: Uint32Array
  shade: Uint16Array
  lum: Uint8Array
  q: Uint8Array
  n: Uint8Array
  flag: Uint8Array
}

export class EraseHistory {
  private steps: ErasedPixels[][] = []
  revision = 0

  get count(): number {
    return this.steps.length
  }

  erase(stroke: EraseStroke, tileAt: (tx: number, ty: number) => Tile | undefined): Tile[] {
    const step: ErasedPixels[] = []
    for (const [tile, mask] of coveredPixels(stroke, tileAt)) {
      const erased = (tile.erased ??= new Uint8Array(mask.length))
      const found: number[] = []
      for (let i = 0; i < mask.length; i++) if (mask[i] && (tile.q[i] !== 0 || !erased[i])) found.push(i)
      if (found.length === 0) continue
      const index = Uint32Array.from(found)
      step.push({
        tile,
        index,
        raw32: Uint32Array.from(index, (i) => tile.raw32[i]),
        shade: Uint16Array.from(index, (i) => tile.shade[i]),
        lum: Uint8Array.from(index, (i) => tile.lum[i]),
        q: Uint8Array.from(index, (i) => tile.q[i]),
        n: Uint8Array.from(index, (i) => tile.n[i]),
        flag: Uint8Array.from(index, (i) => erased[i]),
      })
      for (const i of index) {
        tile.raw32[i] = 0
        tile.shade[i] = 0
        tile.lum[i] = 0
        tile.q[i] = 0
        tile.n[i] = 0
        erased[i] = 1
      }
    }
    if (step.length === 0) return []
    this.steps.push(step)
    this.revision++
    return step.map((s) => s.tile)
  }

  undo(): Tile[] {
    const step = this.steps.pop()
    if (!step) return []
    this.revision++
    for (const { tile, index, raw32, shade, lum, q, n, flag } of step) {
      for (let k = 0; k < index.length; k++) {
        const i = index[k]
        if (tile.erased) tile.erased[i] = flag[k]
        if (tile.q[i] !== 0) continue
        tile.raw32[i] = raw32[k]
        tile.shade[i] = shade[k]
        tile.lum[i] = lum[k]
        tile.q[i] = q[k]
        tile.n[i] = n[k]
      }
    }
    return step.map((s) => s.tile)
  }

  undoAll(): Tile[] {
    const tiles = new Set<Tile>()
    while (this.count > 0) for (const t of this.undo()) tiles.add(t)
    return [...tiles]
  }

  forget(tiles: Iterable<Tile>): void {
    for (const t of tiles) t.erased = undefined
    this.steps = []
    this.revision++
  }
}

function coveredPixels(
  { points, radius }: EraseStroke,
  tileAt: (tx: number, ty: number) => Tile | undefined,
): Map<Tile, Uint8Array> {
  const covered = new Map<Tile, Uint8Array>()
  if (points.length < 2 || !(radius > 0)) return covered
  const r2 = radius * radius
  const last = Math.max(0, points.length - 4)
  for (let s = 0; s <= last; s += 2) {
    const ax = points[s]
    const ay = points[s + 1]
    const bx = points[s + 2] ?? ax
    const by = points[s + 3] ?? ay
    const dx = bx - ax
    const dy = by - ay
    const length2 = dx * dx + dy * dy
    const minX = Math.floor(Math.min(ax, bx) - radius)
    const minY = Math.floor(Math.min(ay, by) - radius)
    const maxX = Math.ceil(Math.max(ax, bx) + radius)
    const maxY = Math.ceil(Math.max(ay, by) + radius)
    for (let ty = Math.floor(minY / TILE_SIZE); ty <= Math.floor(maxY / TILE_SIZE); ty++) {
      for (let tx = Math.floor(minX / TILE_SIZE); tx <= Math.floor(maxX / TILE_SIZE); tx++) {
        const tile = tileAt(tx, ty)
        if (!tile) continue
        const ox = tx * TILE_SIZE
        const oy = ty * TILE_SIZE
        let mask = covered.get(tile)
        for (let y = Math.max(0, minY - oy); y <= Math.min(TILE_SIZE - 1, maxY - oy); y++) {
          const py = oy + y + 0.5
          for (let x = Math.max(0, minX - ox); x <= Math.min(TILE_SIZE - 1, maxX - ox); x++) {
            const px = ox + x + 0.5
            const t = length2 > 0 ? Math.min(1, Math.max(0, ((px - ax) * dx + (py - ay) * dy) / length2)) : 0
            const ex = px - ax - t * dx
            const ey = py - ay - t * dy
            if (ex * ex + ey * ey > r2) continue
            if (!mask) covered.set(tile, (mask = new Uint8Array(TILE_SIZE * TILE_SIZE)))
            mask[y * TILE_SIZE + x] = 1
          }
        }
      }
    }
  }
  return covered
}
