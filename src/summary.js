import { z } from 'zod'

const name = z.string().trim().min(1)
export const searchFields = z.object({
  intent: name.optional(), key: name.optional(), scope: name,
  kind: name.optional(), catalog: name.optional()
})
// Each public label identifies evidence in one immutable file revision.
export const passageList = z.array(z.object({
  label: name.max(160), file: name,
  span: z.tuple([z.int().nonnegative(), z.int().positive()]).refine(([start, end]) => end > start)
}))
export const artifactSummary = z.object({
  id: name,
  revision: name,
  scope: name,
  kind: name,
  catalog: name.optional(),
  state: z.enum(['published', 'pending']).default('published'),
  description: name,
  entries: z.array(name).optional(),
  passages: passageList.optional()
})
