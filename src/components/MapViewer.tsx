import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode, type RefObject } from 'react'
import { Crosshair, Eraser, Maximize, Minus, Plus, RotateCcw, ScanSearch, Undo2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Slider } from '@/components/ui/slider'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { TileStore } from '@/hooks/useStitcher'
import { cn } from '@/lib/utils'
import type { EraseStroke } from '@/stitcher/erase'

export interface FrameRect {
  x: number
  y: number
  w: number
  h: number
}

type Mode = 'fit' | 'follow' | 'free'

interface Props {
  store: RefObject<TileStore>
  version: number
  /** Area of the map currently visible in the game (world coordinates). */
  frame: FrameRect | null
  frameColor: string
  /** Called with tile keys ("tx,ty") whose full-resolution bitmap the viewer would like. */
  onNeedFullTiles?: (keys: string[]) => void
  canErase: boolean
  eraseCount: number
  eraseTrimmed: boolean
  onErase: (stroke: EraseStroke) => Promise<void>
  onUndoErase: () => void
  onResetErase: () => void
  className?: string
}

const MIN_ZOOM = 0.02
const MAX_ZOOM = 8
const MIN_BRUSH = 6
const MAX_BRUSH = 200
const SIZE_PREVIEW_MS = 900

function shortcutLetter(e: KeyboardEvent): string {
  return /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : e.code.replace('Key', '').toLowerCase()
}

function isShortcutBlocked(e: KeyboardEvent): boolean {
  const typing = e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')
  return !!typing || !!document.querySelector('[role="dialog"]')
}

/** Pan/zoom canvas that draws the downscaled tile previews coming from the worker. */
export function MapViewer({
  store,
  version,
  frame,
  frameColor,
  onNeedFullTiles,
  canErase,
  eraseCount,
  eraseTrimmed,
  onErase,
  onUndoErase,
  onResetErase,
  className,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const view = useRef({ cx: 0, cy: 0, zoom: 0.25 })
  const size = useRef({ w: 1, h: 1, dpr: 1 })
  const raf = useRef(0)
  const frameRef = useRef(frame)
  const [mode, setMode] = useState<Mode>('fit')
  const [zoomPct, setZoomPct] = useState(25)
  /** Tint the parts of the map that are not well captured yet. */
  const [showConfidence, setShowConfidence] = useState(false)
  const [eraserOn, setEraserOn] = useState(false)
  const [brushSize, setBrushSize] = useState(40)
  const [sizing, setSizing] = useState(false)
  const sizingTimer = useRef(0)
  const erasing = eraserOn && canErase
  const cursorRef = useRef<HTMLDivElement>(null)
  const stroke = useRef<(EraseStroke & { pointerId: number }) | null>(null)
  const pendingStrokes = useRef(new Set<EraseStroke>())

  useLayoutEffect(() => {
    frameRef.current = frame
  }, [frame])

  const draw = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const { w, h, dpr } = size.current
    const { cx, cy, zoom } = view.current
    const { tiles, full, stale, tileSize: T, previewScale } = store.current
    // Previews would be visibly upscaled: use full-resolution tiles instead.
    const wantFull = zoom * previewScale > 1.2
    const missing: string[] = []
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * (w / 2 - cx * zoom), dpr * (h / 2 - cy * zoom))
    ctx.imageSmoothingEnabled = zoom < 1
    ctx.imageSmoothingQuality = 'high'
    const left = cx - w / 2 / zoom
    const top = cy - h / 2 / zoom
    const right = cx + w / 2 / zoom
    const bottom = cy + h / 2 / zoom
    // Overlap tiles by half a screen pixel to hide hairline seams.
    const pad = 0.5 / zoom
    for (const [k, t] of tiles) {
      const x = t.tx * T
      const y = t.ty * T
      if (x > right || y > bottom || x + T < left || y + T < top) continue
      const hi = wantFull ? full.get(k) : undefined
      if (wantFull && (!hi || stale.has(k))) missing.push(k)
      ctx.drawImage((hi ?? t).bitmap, x, y, T + pad, T + pad)
    }
    if (missing.length) onNeedFullTiles?.(missing)
    if (showConfidence) {
      ctx.imageSmoothingEnabled = false
      for (const t of tiles.values()) {
        const x = t.tx * T
        const y = t.ty * T
        if (!t.overlay || x > right || y > bottom || x + T < left || y + T < top) continue
        ctx.drawImage(t.overlay, x, y, T, T)
      }
    }
    ctx.globalCompositeOperation = 'destination-out'
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    ctx.strokeStyle = '#000'
    for (const s of stroke.current ? [...pendingStrokes.current, stroke.current] : pendingStrokes.current) {
      ctx.lineWidth = s.radius * 2
      ctx.beginPath()
      ctx.moveTo(s.points[0], s.points[1])
      ctx.lineTo(s.points[0], s.points[1])
      for (let i = 2; i < s.points.length; i += 2) ctx.lineTo(s.points[i], s.points[i + 1])
      ctx.stroke()
    }
    ctx.globalCompositeOperation = 'source-over'
    const f = frameRef.current
    if (f) {
      ctx.lineWidth = 2 / zoom
      ctx.strokeStyle = frameColor
      ctx.setLineDash([8 / zoom, 6 / zoom])
      ctx.strokeRect(f.x, f.y, f.w, f.h)
      ctx.setLineDash([])
    }
  }, [store, frameColor, onNeedFullTiles, showConfidence])

  const requestDraw = useCallback(() => {
    if (raf.current) return
    raf.current = requestAnimationFrame(() => {
      raf.current = 0
      draw()
    })
  }, [draw])

  useEffect(
    () => () => {
      // Reset too: under StrictMode effects unmount/remount, and a stale id here
      // would make requestDraw() think a frame is already pending forever.
      cancelAnimationFrame(raf.current)
      raf.current = 0
    },
    [],
  )

  const setZoom = useCallback((zoom: number) => {
    view.current.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom))
    setZoomPct(Math.round(view.current.zoom * 100))
  }, [])

  const fit = useCallback(() => {
    const { tiles, tileSize: T } = store.current
    const f = frameRef.current
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const t of tiles.values()) {
      minX = Math.min(minX, t.tx * T)
      minY = Math.min(minY, t.ty * T)
      maxX = Math.max(maxX, (t.tx + 1) * T)
      maxY = Math.max(maxY, (t.ty + 1) * T)
    }
    if (f) {
      minX = Math.min(minX, f.x)
      minY = Math.min(minY, f.y)
      maxX = Math.max(maxX, f.x + f.w)
      maxY = Math.max(maxY, f.y + f.h)
    }
    if (minX === Infinity) return
    const { w, h } = size.current
    view.current.cx = (minX + maxX) / 2
    view.current.cy = (minY + maxY) / 2
    setZoom(Math.min(w / (maxX - minX), h / (maxY - minY)) * 0.92)
  }, [store, setZoom])

  // Follow / fit modes react to new data.
  useEffect(() => {
    if (mode === 'fit') fit()
    else if (mode === 'follow' && frame) {
      view.current.cx = frame.x + frame.w / 2
      view.current.cy = frame.y + frame.h / 2
    }
    requestDraw()
  }, [mode, version, frame, fit, requestDraw, showConfidence])

  // Canvas sizing.
  useEffect(() => {
    const container = containerRef.current
    const canvas = canvasRef.current
    if (!container || !canvas) return
    const ro = new ResizeObserver(() => {
      const rect = container.getBoundingClientRect()
      const dpr = window.devicePixelRatio || 1
      size.current = { w: Math.max(1, rect.width), h: Math.max(1, rect.height), dpr }
      canvas.width = Math.round(size.current.w * dpr)
      canvas.height = Math.round(size.current.h * dpr)
      if (mode === 'fit') fit()
      requestDraw()
    })
    ro.observe(container)
    return () => ro.disconnect()
  }, [fit, mode, requestDraw])

  // Wheel zoom around the cursor (non-passive so we can prevent page scroll).
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if (stroke.current) return
      const rect = canvas.getBoundingClientRect()
      const mx = e.clientX - rect.left - rect.width / 2
      const my = e.clientY - rect.top - rect.height / 2
      const v = view.current
      const wx = v.cx + mx / v.zoom
      const wy = v.cy + my / v.zoom
      setZoom(v.zoom * Math.exp(-e.deltaY * 0.0015))
      v.cx = wx - mx / v.zoom
      v.cy = wy - my / v.zoom
      setMode('free')
      requestDraw()
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [requestDraw, setZoom])

  const previewSize = () => {
    setSizing(true)
    window.clearTimeout(sizingTimer.current)
    sizingTimer.current = window.setTimeout(() => setSizing(false), SIZE_PREVIEW_MS)
  }

  useEffect(() => () => window.clearTimeout(sizingTimer.current), [])

  useEffect(() => {
    if (!canErase) return
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || shortcutLetter(e) !== 'e') return
      if (isShortcutBlocked(e)) return
      e.preventDefault()
      setEraserOn((on) => !on)
      setMode('free')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [canErase])

  const cancelStroke = useCallback(() => {
    if (!stroke.current) return false
    stroke.current = null
    requestDraw()
    return true
  }, [requestDraw])

  useEffect(() => {
    if (!erasing) return
    const onKey = (e: KeyboardEvent) => {
      const undo = (e.ctrlKey || e.metaKey) && !e.shiftKey && shortcutLetter(e) === 'z'
      if ((!undo && e.key !== 'Escape') || isShortcutBlocked(e)) return
      e.preventDefault()
      if (cancelStroke()) return
      if (undo) onUndoErase()
      else setEraserOn(false)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', cancelStroke)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', cancelStroke)
      cancelStroke()
    }
  }, [erasing, onUndoErase, cancelStroke])

  const toWorld = (e: PointerEvent<HTMLCanvasElement>): [number, number] => {
    const rect = e.currentTarget.getBoundingClientRect()
    const v = view.current
    return [
      v.cx + (e.clientX - rect.left - rect.width / 2) / v.zoom,
      v.cy + (e.clientY - rect.top - rect.height / 2) / v.zoom,
    ]
  }

  const moveCursor = (e: PointerEvent<HTMLCanvasElement>) => {
    const cursor = cursorRef.current
    if (!cursor) return
    const rect = e.currentTarget.getBoundingClientRect()
    cursor.style.opacity = '1'
    cursor.style.transform = `translate(${e.clientX - rect.left}px, ${e.clientY - rect.top}px) translate(-50%, -50%)`
  }

  const hideCursor = () => {
    if (cursorRef.current) cursorRef.current.style.opacity = '0'
  }

  const finishStroke = (commit: boolean) => {
    const current = stroke.current
    if (!current) return
    stroke.current = null
    if (commit) {
      const done: EraseStroke = { points: current.points, radius: current.radius }
      pendingStrokes.current.add(done)
      void onErase(done).finally(() => {
        pendingStrokes.current.delete(done)
        requestDraw()
      })
    }
    requestDraw()
  }

  const drag = useRef<{ x: number; y: number } | null>(null)
  const onPointerDown = (e: PointerEvent<HTMLCanvasElement>) => {
    if (erasing && e.button === 0) {
      if (!e.isPrimary || stroke.current) return
      e.currentTarget.setPointerCapture(e.pointerId)
      moveCursor(e)
      stroke.current = { pointerId: e.pointerId, points: toWorld(e), radius: brushSize / 2 / view.current.zoom }
      requestDraw()
      return
    }
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { x: e.clientX, y: e.clientY }
  }
  const onPointerMove = (e: PointerEvent<HTMLCanvasElement>) => {
    if (erasing) moveCursor(e)
    if (stroke.current?.pointerId === e.pointerId) {
      stroke.current.points.push(...toWorld(e))
      requestDraw()
      return
    }
    if (!drag.current) return
    const v = view.current
    v.cx -= (e.clientX - drag.current.x) / v.zoom
    v.cy -= (e.clientY - drag.current.y) / v.zoom
    drag.current = { x: e.clientX, y: e.clientY }
    if (mode !== 'free') setMode('free')
    requestDraw()
  }
  const onPointerUp = (e: PointerEvent<HTMLCanvasElement>) => {
    if (stroke.current?.pointerId === e.pointerId) finishStroke(e.type === 'pointerup')
    drag.current = null
    if (e.pointerType !== 'mouse') hideCursor()
  }

  const zoomBy = (factor: number) => {
    setZoom(view.current.zoom * factor)
    setMode((m) => (m === 'fit' ? 'free' : m))
    requestDraw()
  }

  return (
    <div ref={containerRef} className={cn('relative overflow-hidden', className)}>
      <canvas
        ref={canvasRef}
        className={cn(
          'absolute inset-0 size-full touch-none',
          erasing ? 'cursor-crosshair' : 'cursor-grab active:cursor-grabbing',
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onPointerLeave={hideCursor}
        onContextMenu={(e) => {
          if (erasing) e.preventDefault()
        }}
        onDoubleClick={() => {
          if (!erasing) setMode('fit')
        }}
      />
      {erasing && (
        <>
          <div
            ref={cursorRef}
            className="pointer-events-none absolute top-0 left-0 rounded-full border-2 border-white opacity-0 shadow-[0_0_0_1px_black]"
            style={{ width: brushSize, height: brushSize }}
          />
          {sizing && (
            <div
              className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white bg-primary/35 shadow-[0_0_0_1px_black]"
              style={{ width: brushSize, height: brushSize }}
            />
          )}
          <div className="absolute top-3 left-3 flex w-64 max-w-[calc(100%-1.5rem)] flex-col gap-2.5 rounded-lg border bg-background/90 p-3 text-xs backdrop-blur">
            <div className="flex items-center justify-between">
              <span className="font-medium">Erase brush</span>
              <span className="tabular-nums text-muted-foreground">{brushSize} px</span>
            </div>
            <Slider
              aria-label="Brush size"
              min={MIN_BRUSH}
              max={MAX_BRUSH}
              step={2}
              value={[brushSize]}
              onPointerDown={previewSize}
              onValueChange={([value]) => {
                setBrushSize(value)
                previewSize()
              }}
            />
            <div className="flex gap-2">
              <Button size="xs" variant="secondary" disabled={eraseCount === 0} onClick={onUndoErase}>
                <Undo2 /> Undo
              </Button>
              <Button size="xs" variant="ghost" disabled={eraseCount === 0} onClick={onResetErase}>
                <RotateCcw /> Restore all
              </Button>
            </div>
            {eraseTrimmed && (
              <p role="status" className="font-medium">
                Undo history is full. The oldest strokes can no longer be restored.
              </p>
            )}
            <p className="text-muted-foreground">
              Drag to delete; the next stitch can rebuild it. Right-drag to move the map, scroll to zoom, Esc cancels a stroke, press E to close.
            </p>
          </div>
        </>
      )}
      {showConfidence && (
        <div className="absolute bottom-3 left-3 flex flex-col gap-1 rounded-lg border bg-background/80 px-2.5 py-2 text-xs backdrop-blur">
          <span className="flex items-center gap-2">
            <span className="size-2.5 rounded-sm bg-red-500" /> Low confidence: only seen at the screen edge or under the HUD
          </span>
          <span className="flex items-center gap-2">
            <span className="size-2.5 rounded-sm bg-amber-500" /> Not yet sharp: stop the camera here, or add a screenshot of it
          </span>
        </div>
      )}
      <div className="absolute right-3 bottom-3 flex items-center gap-1 rounded-lg border bg-background/80 p-1 backdrop-blur">
        <ViewButton
          label="Show where the map is not well captured yet"
          active={showConfidence}
          onClick={() => setShowConfidence((v) => !v)}
        >
          <ScanSearch />
        </ViewButton>
        <ViewButton
          label="Erase parts of the map (E)"
          shortcut="E"
          active={erasing}
          disabled={!canErase}
          onClick={() => {
            setEraserOn(!erasing)
            setMode('free')
          }}
        >
          <Eraser />
        </ViewButton>
        <ViewButton label="Zoom out" onClick={() => zoomBy(1 / 1.5)}>
          <Minus />
        </ViewButton>
        <span className="w-12 text-center text-xs tabular-nums text-muted-foreground">{zoomPct}%</span>
        <ViewButton label="Zoom in" onClick={() => zoomBy(1.5)}>
          <Plus />
        </ViewButton>
        <ViewButton label="Fit whole map (double-click)" active={mode === 'fit'} onClick={() => setMode('fit')}>
          <Maximize />
        </ViewButton>
        <ViewButton label="Follow the camera" active={mode === 'follow'} onClick={() => setMode('follow')}>
          <Crosshair />
        </ViewButton>
      </div>
    </div>
  )
}

function ViewButton({
  label,
  active,
  disabled,
  shortcut,
  onClick,
  children,
}: {
  label: string
  active?: boolean
  disabled?: boolean
  shortcut?: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-sm"
          variant={active ? 'secondary' : 'ghost'}
          aria-label={label}
          aria-pressed={active}
          disabled={disabled}
          onClick={onClick}
          aria-keyshortcuts={shortcut}
          className="relative"
        >
          {children}
          {shortcut && (
            <kbd
              aria-hidden
              className="pointer-events-none absolute -top-1.5 -right-1.5 flex size-3.5 items-center justify-center rounded-sm border bg-muted font-sans text-[9px] leading-none font-semibold text-foreground"
            >
              {shortcut}
            </kbd>
          )}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  )
}
