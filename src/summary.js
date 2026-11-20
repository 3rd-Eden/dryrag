import { z } from 'zod'

const name = z.string().trim().min(1)
export const artifactSummary = z.object({
  id: name,
  revision: name,
  scope: name,
  kind: name,
  catalog: name.optional(),
  state: z.enum(['published', 'pending']).default('published'),
  description: name,
  entries: z.array(name).optional()
})
