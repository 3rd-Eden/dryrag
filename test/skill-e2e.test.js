import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createRepositorySkill, readSkillInstructions, runSkillBenchmark } from '../examples/skill.mjs'

test('independent agents discover, follow and refresh the testing skill for a real checkout', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dryrag-skill-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const calls = []
  const report = await runSkillBenchmark({
    directory, projectDir: resolve(import.meta.dirname, '..'),
    createSkill(input) {
      assert.match(input.files['test/decisions.test.js'], /Jev sends a bounded choice/)
      calls.push({ previous: input.previous?.revision, testScript: input.testScript })
      return createRepositorySkill(input)
    }
  })

  const [first, rediscovered, unrelatedEdit, revised, nextAgent] = report.visits
  assert.deepEqual(calls, [
    { previous: undefined, testScript: 'test' }, { previous: first.revision, testScript: 'test:contracts' }
  ])
  assert.equal(rediscovered.revision, first.revision)
  assert.equal(unrelatedEdit.revision, first.revision)
  assert.equal(nextAgent.revision, revised.revision)
  assert.equal(report.pinnedRevision, first.revision)
  const instructions = await readFile(join(report.skillDir, 'references/testing.md'), 'utf8')
  assert.match(instructions, /npm run test:contracts/)
  assert.match(instructions, /decisions\.test\.js/)
})


test('reject a refreshed skill that still recommends the obsolete command in its main file', () => {
  const artifact = createRepositorySkill({
    files: { 'package.json': '{"name":"example"}', 'test/demo.test.js': '' }, testScript: 'test:contracts'
  })
  artifact.files['SKILL.md'] += '\nRun npm test first.\n'
  assert.throws(() => readSkillInstructions(artifact.files), /Conflicting npm commands/)
})
