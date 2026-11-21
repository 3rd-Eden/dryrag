import { AutoModelForSequenceClassification, AutoTokenizer, pipeline } from '@huggingface/transformers'

const encoderId = 'Xenova/all-MiniLM-L6-v2'
const rankerId = 'Xenova/ms-marco-MiniLM-L-6-v2'
const encoderRevision = '751bff37182d3f1213fa05d7196b954e230abad9'
const rankerRevision = 'a09144355adeed5f58c8ed011d209bf8ee5a1fec'
const encoder = await pipeline('feature-extraction', process.env.ENCODER_PATH || encoderId, {
  revision: encoderRevision, dtype: 'q8', device: 'cpu'
})
let rankerComponents

export async function embed(text) {
  const output = await encoder(text, { pooling: 'mean', normalize: true })
  return output.tolist()
}
export async function rankHits(query, hits) {
  if (hits.length === 0) return []
  const source = process.env.RANKER_PATH || rankerId
  rankerComponents ??= Promise.all([
    AutoTokenizer.from_pretrained(source, { revision: rankerRevision }),
    AutoModelForSequenceClassification.from_pretrained(source, {
      revision: rankerRevision, dtype: 'q8', device: 'cpu'
    })
  ])
  const [tokenizer, ranker] = await rankerComponents
  const inputs = tokenizer(hits.map(() => query), {
    text_pair: hits.map(hit => hit.document.text), padding: true, truncation: true
  })
  const { logits } = await ranker(inputs)
  const scores = logits.tolist()
  return hits.map((hit, i) => ({ ...hit, score: scores[i][0] })).sort((a, b) => b.score - a.score)
}
