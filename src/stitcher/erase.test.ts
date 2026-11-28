import { describe, expect, it } from 'vitest'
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
