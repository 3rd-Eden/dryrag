import { readFile } from 'node:fs/promises'
import OpenAI from 'openai'

/** Call this factory only when the user selects live generation. */
export function createLiveGenerator({ model, baseURL, apiKey, onUsage } = {}) {
  if (!model) throw new Error('Live generation requires a model name')
  const url = baseURL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)
  const credential = apiKey ?? (local ? 'local' : new URL(url).origin === 'https://api.openai.com' && process.env.OPENAI_API_KEY)
  if (!credential) throw new Error('Set DRYRAG_GENERATION_API_KEY for the configured endpoint')
  const client = new OpenAI({ baseURL: url, apiKey: credential })

  async function generateJson({ system, prompt, schema }) {
    const response = await client.chat.completions.create({
      model,
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
      response_format: schema
        ? { type: 'json_schema', json_schema: { name: 'artifact', strict: true, schema } }
        : { type: 'json_object' },
      ...(local && { temperature: 0 }),
      max_completion_tokens: 2048
    })
    onUsage?.(response.usage)
    const choice = response.choices[0]
    if (choice?.finish_reason !== 'stop' || !choice.message.content || choice.message.refusal) {
      throw new Error(`Model did not return a complete artifact (finish reason: ${choice?.finish_reason})`)
    }
    return JSON.parse(choice.message.content)
  }
  return { generateJson }
}

// Author the prose and test command with the model, then serialize the skill files.
export function createLiveSkill(generateJson) {
  return async function createSkill({ request, previous, reason, files, testScript }) {
    const manifest = JSON.parse(files['package.json'])
    const suites = Object.entries(files).filter(([path]) => path.startsWith('test/')).map(([path, content]) => ({
      path, tests: [...content.matchAll(/^test\(['"](.+?)['"],/gm)].slice(0, 3).map(match => match[1])
    }))
    const system = await readFile(new URL('./skills/create-repository-skill/SKILL.md', import.meta.url), 'utf8')
    const prompt = [
      'Request: ' + request.intent, previous ? 'Earlier skill: ' + JSON.stringify(previous.files) : '',
      'Current repository evidence:', JSON.stringify({ package: manifest.name, reason, suites, command: `npm run ${testScript}` }),
      'Use the current command from the manifest: npm run ' + testScript
    ].filter(Boolean).join('\n')
    const text = { type: 'string' }
    const descriptionByPath = Object.fromEntries(suites.map(suite => [suite.path, text]))
    const schema = {
      type: 'object', additionalProperties: false, required: ['description', 'whenToUse', 'command', 'tests'],
      properties: {
        description: text, whenToUse: text, command: text,
        tests: { type: 'object', properties: descriptionByPath, required: Object.keys(descriptionByPath), additionalProperties: false }
      }
    }
    const content = await generateJson({ system, prompt, schema })
    for (const value of [content.description, content.whenToUse, content.command, ...Object.values(content.tests)]) {
      if (typeof value !== 'string' || !value.trim()) throw new Error('Model returned an empty skill field')
    }
    if (/\bnpm\s+run\b/.test(content.whenToUse)) throw new Error('Skill instructions included a command outside the reference')
    return {
      description: content.description,
      files: {
        'SKILL.md': [
          '---', 'name: run-repository-tests', 'description: ' + JSON.stringify(content.description), '---',
          '', content.whenToUse, '', '[Testing reference](references/testing.md)', ''
        ].join('\n'),
        'references/testing.md': [
          '# Testing ' + manifest.name, '', '```sh', content.command, '```', '',
          ...Object.entries(content.tests).map(([path, purpose]) => '- ' + path + ' — ' + purpose), ''
        ].join('\n')
      }
    }
  }
}
