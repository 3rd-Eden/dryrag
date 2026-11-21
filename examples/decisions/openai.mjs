import { instructions, selection } from './selection.mjs'
import { definePlugin } from '../../src/plugins.js'

export function openaiJudge(client, model = 'gpt-6-luna', onUsage) {
  return async function judge(input) {
    const { evidence, criteria, result } = selection(input)
    const response = await client.decisions.create({
      model,
      input: [{ role: 'user', content: [{ type: 'input_json', data: evidence }] }],
      questions: [{
        type: 'choice',
        name: 'artifact',
        instructions,
        choices: Object.entries(criteria).map(([value, description]) => ({ value, description }))
      }]
    })
    onUsage?.(response.usage)
    const answer = response.answers?.find(item => item.name === 'artifact')
    if (answer?.type === 'refusal') return { action: 'needs-context' }
    return result(answer)
  }
}

export function openaiPlugin(client, model, onUsage) {
  return definePlugin({ name: 'openai', provides: { judge: openaiJudge(client, model, onUsage) } })
}
