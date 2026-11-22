import { instructions, selection } from './selection.mjs'
import { fitsModelRequest } from './budget.mjs'

export function openaiJudge(client, model = 'gpt-6-luna', onUsage, budget) {
  return async function judge(input) {
    const { evidence, criteria, result } = selection(input)
    const body = {
      model,
      input: [{ role: 'user', content: [{ type: 'input_json', data: evidence }] }],
      questions: [{
        type: 'choice',
        name: 'artifact',
        instructions,
        choices: Object.entries(criteria).map(([value, description]) => ({ value, description }))
      }]
    }
    if (!fitsModelRequest(body, 128, budget)) return { action: 'needs-context' }
    const response = await client.decisions.create(body)
    onUsage?.(response.usage)
    const answer = response.answers?.find(item => item.name === 'artifact')
    if (answer?.type === 'refusal') return { action: 'needs-context' }
    return result(answer)
  }
}

export async function openaiPlugin(host, { client, model, onUsage, budget }) {
  host.dryragOptions.judge = openaiJudge(client, model, onUsage, budget)
}
