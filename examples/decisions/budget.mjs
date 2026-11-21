import { countTokens as defaultCount } from 'gpt-tokenizer'

// Check the serialized provider request, including the tool schema. The host
// can supply its model's tokenizer and reserve space for provider framing.
export function fitsModelRequest(body, replyTokens, {
  contextTokens = 4096, framingTokens = 128, countTokens = defaultCount
} = {}) {
  if (!Number.isSafeInteger(contextTokens) || contextTokens <= 0 ||
      !Number.isSafeInteger(framingTokens) || framingTokens < 0) throw new RangeError('Invalid model context or framing allowance')
  const used = countTokens(JSON.stringify(body))
  if (!Number.isSafeInteger(used) || used < 0) throw new TypeError('Invalid model token count')
  return used + replyTokens + framingTokens <= contextTokens
}
