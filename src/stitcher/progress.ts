export type ImageStage = 'read' | 'prepare' | 'hud' | 'locate' | 'check' | 'draw'

export interface ImageProgress {
  stage: ImageStage
  done: number
  total: number
}

const STAGES: Record<ImageStage, { from: number; to: number; label: string; counted: boolean }> = {
  read: { from: 0, to: 0.1, label: 'Reading images', counted: true },
  prepare: { from: 0.1, to: 0.2, label: 'Preparing images', counted: true },
  hud: { from: 0.2, to: 0.25, label: 'Detecting the HUD', counted: false },
  locate: { from: 0.25, to: 0.6, label: 'Matching images', counted: true },
  check: { from: 0.6, to: 0.75, label: 'Checking positions', counted: true },
  draw: { from: 0.75, to: 1, label: 'Drawing the map', counted: false },
}

export function imageProgressFraction({ stage, done, total }: ImageProgress): number {
  const { from, to } = STAGES[stage]
  return from + (to - from) * (total > 0 ? Math.min(1, done / total) : 0)
}

export function imageProgressLabel({ stage, done, total }: ImageProgress): string {
  const { label, counted } = STAGES[stage]
  return counted && total > 0 ? `${label} (${Math.min(done, total)} of ${total})` : label
}
