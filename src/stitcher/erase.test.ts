import { describe, expect, it } from 'vitest'
import { EraseHistory, STROKE_TOO_LARGE } from './erase'
import { ENDFIELD_VIGNETTE, TILE_SIZE, type Tile } from './mosaic'
import { DEFAULT_SETTINGS, Stitcher, type StitchSettings } from './stitcher'
import { makeWorld, renderFrame } from './synthetic'

const FW = 640
const FH = 360
const NO_CROP: StitchSettings = { ...DEFAULT_SETTINGS, crop: { top: 0, bottom: 0, left: 0, right: 0 } }

/** A map built from a short video pan to the right, so later screenshots are only added to it. */
function videoMap() {
  const world = makeWorld(1400, 700, 3)
  const stitcher = new Stitcher(NO_CROP)
  const frame = (x: number, y: number, i: number) =>
    stitcher.process({ rgba: renderFrame(world, x, y, FW, FH, 1, 0, 7, ENDFIELD_VIGNETTE), width: FW, height: FH, timestamp: i * 33 })
  let i = 0
  // Video is drawn where the camera stops: stand still at both ends of the pan.
  const first = frame(40, 80, i++)
  for (let k = 0; k < 20; k++) frame(40, 80, i++)
  for (let x = 48; x <= 400; x += 8) frame(x, 80, i++)
  for (let k = 0; k < 20; k++) frame(400, 80, i++)
  // World position → map position.
  const toMap = (x: number, y: number): [number, number] => [x - 40 + first.x, y - 80 + first.y]
  return { world, stitcher, toMap }
}

function covered(stitcher: Stitcher, [x, y]: [number, number]): boolean {
  const t = stitcher.mosaic.getTile(Math.floor(x / TILE_SIZE), Math.floor(y / TILE_SIZE)) as Tile | undefined
  return !!t && t.q[(y - t.ty * TILE_SIZE) * TILE_SIZE + (x - t.tx * TILE_SIZE)] !== 0
}

const PIXELS = TILE_SIZE * TILE_SIZE

/** A tile whose first `rows` rows are covered, each pixel with its own colour. */
function tile(rows: number): Tile {
  const t = {
    tx: 0,
    ty: 0,
    raw32: new Uint32Array(PIXELS),
    shade: new Uint16Array(PIXELS),
    lum: new Uint8Array(PIXELS),
    q: new Uint8Array(PIXELS),
    n: new Uint8Array(PIXELS),
  }
  for (let i = 0; i < rows * TILE_SIZE; i++) {
    t.raw32[i] = (0xff000000 | i) >>> 0
    t.shade[i] = 1000 + (i % 7)
    t.lum[i] = i % 251
    t.q[i] = 200
    t.n[i] = 1
  }
  return t as unknown as Tile
}

const only = (t: Tile) => (tx: number, ty: number) => (tx === 0 && ty === 0 ? t : undefined)

/** A stroke through the middle of the tile, wide enough to cover all of it. */
const wholeTile = { points: [0, TILE_SIZE / 2, TILE_SIZE - 1, TILE_SIZE / 2], radius: TILE_SIZE }

describe('erase history', () => {
  it('keeps only the position of empty pixels, and undo restores everything', () => {
    const t = tile(TILE_SIZE / 2)
    const before = { raw32: t.raw32.slice(), shade: t.shade.slice(), lum: t.lum.slice(), q: t.q.slice(), n: t.n.slice() }
    const history = new EraseHistory()
    expect(history.erase(wholeTile, only(t))).toEqual([t])
    const half = PIXELS / 2
    // Covered pixels keep all 14 bytes for undo, empty ones only their 4-byte position.
    expect(history.size).toBe(half * 14 + half * 4)
    expect(t.q.every((v) => v === 0)).toBe(true)
    expect(t.erased!.every((v) => v === 1)).toBe(true)

    // Erasing the same spot again has nothing left to change.
    expect(history.erase(wholeTile, only(t))).toEqual([])
    expect(history.count).toBe(1)

    history.undo()
    expect(history.size).toBe(0)
    expect(t.erased!.every((v) => v === 0)).toBe(true)
    expect(t.raw32).toEqual(before.raw32)
    expect(t.shade).toEqual(before.shade)
    expect(t.lum).toEqual(before.lum)
    expect(t.q).toEqual(before.q)
    expect(t.n).toEqual(before.n)
  })

  it('refuses a stroke too large to undo, before changing anything', () => {
    const t = tile(TILE_SIZE)
    const q = t.q.slice()
    const history = new EraseHistory(PIXELS * 14 - 1)
    expect(() => history.erase(wholeTile, only(t))).toThrow(STROKE_TOO_LARGE)
    expect(history.count).toBe(0)
    expect(history.size).toBe(0)
    expect(t.q).toEqual(q)
    // A stroke that fits is still taken.
    expect(history.erase({ points: [100, 100, 120, 100], radius: 10 }, only(t))).toEqual([t])
  })
})

describe('erasing', () => {
  it('keeps the undo history when screenshots are added to a video map', () => {
    const { world, stitcher, toMap } = videoMap()
    const spot = toMap(290, 260)
    expect(covered(stitcher, spot)).toBe(true)
    stitcher.mosaic.erase({ points: [spot[0], spot[1], spot[0] + 20, spot[1]], radius: 20 })
    expect(stitcher.mosaic.eraseCount).toBe(1)
    expect(covered(stitcher, spot)).toBe(false)

    // A screenshot of the right-hand part of the map: it does not reach the erased spot.
    const shot = { rgba: renderFrame(world, 420, 120, FW, FH, 1, 0, 7, ENDFIELD_VIGNETTE), width: FW, height: FH }
    expect(stitcher.stitchImages([shot]).placed).toBe(1)

    expect(stitcher.mosaic.eraseCount).toBe(1)
    stitcher.mosaic.undoErase()
    expect(covered(stitcher, spot)).toBe(true)
  }, 120000)
})
