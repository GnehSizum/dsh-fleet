import { z } from 'zod'

const limitSchema = z.int().min(1)
const poolsSchema = z.strictObject({ codex: limitSchema, agy: limitSchema, ds: limitSchema })

export const savedControlSchema = z.strictObject({
  paused: z.boolean(),
  maxConcurrent: limitSchema,
  pools: poolsSchema,
})

export const controlUpdateSchema = savedControlSchema.extend({ pools: poolsSchema.partial() }).partial()

export type FleetControlUpdate = z.output<typeof controlUpdateSchema>
export type FleetLimits = Omit<z.output<typeof savedControlSchema>, 'paused'>
