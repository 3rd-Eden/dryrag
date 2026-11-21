import { choice } from '@typesafe-ai/sdk'
import { instructions, selection } from './selection.mjs'
import { definePlugin } from '../../src/plugins.js'

export function jevJudge(client, model, onUsage) {
  return async function judge(input) {
    const { evidence, criteria, result } = selection(input)
    const response = await client.systemOne({
      model,
      state: evidence,
      questions: { artifact: choice(instructions, criteria) }
    })
    onUsage?.(response.usage)
    return result(response.answers?.artifact)
  }
}

export function jevPlugin(client, model, onUsage) {
  return definePlugin({ name: 'jev', provides: { judge: jevJudge(client, model, onUsage) } })
}
