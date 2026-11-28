import type { EraseStroke } from './erase'
import type { ImageProgress } from './progress'
import type { TilePreview, WorkerRequest, WorkerResponse, WorldRect } from './protocol'
import type { FrameStatus, ImageStitchResult, RebuildResult, StitchSettings } from './stitcher'

export interface ClientEvents {
  status?: (status: FrameStatus, fps: number) => void
  tiles?: (tiles: TilePreview[], tileSize: number, previewScale: number, cleared: boolean) => void
  fullTiles?: (tiles: TilePreview[]) => void
  mask?: (bitmap: ImageBitmap) => void
  streamEnded?: () => void
  erased?: (keys: string[], strokes: number, trimmed: boolean) => void
  error?: (message: string) => void
}

/** Typed wrapper around the stitching worker. */
export class StitcherClient {
  private worker: Worker
  private events: ClientEvents = {}
  private nextRequestId = 1
  /** Requests awaiting the worker's answer (exports, image batches, rebuilds). */
  private pending = new Map<number, { resolve: (r: never) => void; reject: (e: Error) => void }>()
  private frameWaiter: (() => void) | null = null
  private imageProgress = new Map<number, (progress: ImageProgress) => void>()
  /** While a rebuild runs: how it gets frames again, and who hears about its progress. */
  private fetchFrame: ((key: number) => Promise<VideoFrame | null>) | null = null
  private rebuildProgress: ((progress: number) => void) | null = null

  constructor() {
    this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })
    this.worker.onmessage = (e: MessageEvent<WorkerResponse>) => this.handle(e.data)
    this.worker.onerror = (e) => this.events.error?.(e.message || 'Worker crashed')
  }

  on(events: ClientEvents): void {
    this.events = events
  }

  private send(msg: WorkerRequest, transfer: Transferable[] = []): void {
    this.worker.postMessage(msg, transfer)
  }

  /** Stitches still images (screenshots) into the map. The bitmaps are consumed. */
  stitchImages(images: ImageBitmap[], onProgress?: (progress: ImageProgress) => void): Promise<ImageStitchResult> {
    const id = this.nextRequestId++
    if (onProgress) this.imageProgress.set(id, onProgress)
    return new Promise<ImageStitchResult>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (r: never) => void, reject })
      this.send({ type: 'images', id, images }, images)
    }).finally(() => this.imageProgress.delete(id))
  }

  erase(stroke: EraseStroke): Promise<void> {
    return this.request((id) => ({ type: 'erase', id, stroke }))
  }

  undoErase(): void {
    this.send({ type: 'erase-undo' })
  }

  resetErase(): void {
    this.send({ type: 'erase-reset' })
  }

  /**
   * Rebuilds the map from the still frames kept so far. Resolves null if there are none.
   * @param fetchFrame given for a recording: returns the frame that was pushed with
   *   that `refetchKey` again (or null). The rebuild can then use every still frame,
   *   not only those whose pixels fit in memory.
   * @param onProgress called with 0..1 as patches go in
   */
  rebuild(
    fetchFrame?: (key: number) => Promise<VideoFrame | null>,
    onProgress?: (progress: number) => void,
  ): Promise<RebuildResult | null> {
    this.fetchFrame = fetchFrame ?? null
    this.rebuildProgress = onProgress ?? null
    return this.request<RebuildResult | null>((id) => ({ type: 'rebuild', id, canFetch: !!fetchFrame })).finally(() => {
      this.fetchFrame = null
      this.rebuildProgress = null
    })
  }

  private handle(msg: WorkerResponse): void {
    switch (msg.type) {
      case 'status':
        this.events.status?.(msg.status, msg.fps)
        break
      case 'tiles':
        this.events.tiles?.(msg.tiles, msg.tileSize, msg.previewScale, !!msg.cleared)
        break
      case 'full-tiles':
        this.events.fullTiles?.(msg.tiles)
        break
      case 'mask':
        this.events.mask?.(msg.bitmap)
        break
      case 'frame-done':
        this.frameWaiter?.()
        this.frameWaiter = null
        break
      case 'stream-ended':
        this.events.streamEnded?.()
        break
      case 'exported':
        this.settle<ExportResult>(msg.id, { blob: msg.blob, width: msg.width, height: msg.height, scale: msg.scale })
        break
      case 'export-preview':
        this.settle<ExportPreview>(msg.id, { bitmap: msg.bitmap, bounds: msg.bounds })
        break
      case 'images-progress':
        this.imageProgress.get(msg.id)?.(msg.progress)
        break
      case 'erased':
        this.events.erased?.(msg.keys, msg.strokes, msg.trimmed)
        if (msg.id !== undefined) this.settle<void>(msg.id, undefined)
        break
      case 'images-done':
        this.settle<ImageStitchResult>(msg.id, msg.result)
        break
      case 'rebuilt':
        this.settle<RebuildResult | null>(msg.id, msg.result)
        break
      case 'need-frame': {
        const id = msg.id
        const answer = (frame: VideoFrame | null) => this.send({ type: 'rebuild-frame', id, frame }, frame ? [frame] : [])
        if (!this.fetchFrame) answer(null)
        else this.fetchFrame(msg.key).then(answer, () => answer(null))
        break
      }
      case 'rebuild-progress':
        this.rebuildProgress?.(msg.done / msg.total)
        break
      case 'export-failed': {
        const p = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        p?.reject(new Error(msg.message))
        break
      }
      case 'error':
        this.events.error?.(msg.message)
        break
    }
  }

  startStream(stream: ReadableStream<VideoFrame>): void {
    this.send({ type: 'start-stream', stream }, [stream as unknown as Transferable])
  }

  /**
   * Push one frame (fallback path); resolves when the worker is ready for the next.
   * @param refetchKey set if this very frame can be delivered again later (see
   *   `rebuild`): whatever identifies it, e.g. its time in a recording
   */
  pushFrame(frame: VideoFrame, refetchKey?: number): Promise<void> {
    return new Promise((resolve) => {
      this.frameWaiter = resolve
      this.send({ type: 'frame', frame, refetchKey }, [frame])
    })
  }

  stop(): void {
    this.send({ type: 'stop' })
  }

  updateSettings(settings: StitchSettings, maxWidth: number): void {
    this.send({ type: 'settings', settings, maxWidth })
  }

  clearMap(): void {
    this.send({ type: 'clear-map' })
  }

  resetUiMask(): void {
    this.send({ type: 'reset-ui-mask' })
  }

  requestFullTiles(keys: Array<[number, number]>): void {
    this.send({ type: 'request-full-tiles', keys })
  }

  resendTiles(): void {
    this.send({ type: 'resend-tiles' })
  }

  private settle<T>(id: number, value: T): void {
    const p = this.pending.get(id)
    this.pending.delete(id)
    ;(p?.resolve as ((v: T) => void) | undefined)?.(value)
  }

  private request<T>(build: (id: number) => WorkerRequest): Promise<T> {
    const id = this.nextRequestId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (r: never) => void, reject })
      this.send(build(id))
    })
  }

  /** Downscaled snapshot of the whole map for the crop dialog. Fills gaps first, like an export. */
  exportPreview(maxSide = 2048, fillGaps = 16): Promise<ExportPreview> {
    return this.request((id) => ({ type: 'export-preview', id, maxSide, fillGaps }))
  }

  /** `crop` is in world coordinates; omit it to export the whole map. */
  exportPng(crop?: WorldRect, maxPixels = 200_000_000, fillGaps = 16): Promise<ExportResult> {
    return this.request((id) => ({ type: 'export', id, maxPixels, fillGaps, crop }))
  }

  dispose(): void {
    this.worker.terminate()
  }
}

export interface ExportPreview {
  bitmap: ImageBitmap
  /** World rectangle the bitmap covers. */
  bounds: WorldRect
}

export interface ExportResult {
  blob: Blob
  width: number
  height: number
  scale: number
}
