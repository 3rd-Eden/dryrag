import { choice } from '@typesafe-ai/sdk'
import { instructions, selection } from './selection.mjs'
import { fitsModelRequest } from './budget.mjs'

export function jevJudge(client, model, onUsage, budget) {
  return async function judge(input) {
    const { evidence, criteria, result } = selection(input)
    const body = {
      model,
      state: evidence,
      questions: { artifact: choice(instructions, criteria) }
    }
    if (!fitsModelRequest(body, 128, budget)) return { action: 'needs-context' }
    const response = await client.systemOne(body)
    onUsage?.(response.usage)
    return result(response.answers?.artifact)
  }
}

export async function jevPlugin(host, { client, model, onUsage, budget }) {
  host.dryragOptions.judge = jevJudge(client, model, onUsage, budget)
}
