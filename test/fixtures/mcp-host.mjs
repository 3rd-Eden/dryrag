import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { createDryrag } from 'dryrag'
import { createDryragMcpServer } from 'dryrag/mcp'
import { openDiskStore } from 'dryrag/disk'

const store = await openDiskStore(process.argv[2])
const library = createDryrag({
  ...store,
  generate: () => ({ description: 'A repository guide', files: { 'SKILL.md': 'open the guide\n'.repeat(500) } }),
  validate: ({ artifact }) => {
    if (!artifact.files['SKILL.md']) throw new Error('The guide needs SKILL.md')
  },
  assess: () => ({ state: 'fresh' })
})
serveStdio(() => createDryragMcpServer({
  library, scope: 'bookings', instructions: 'Check the booking library first.', evidenceTokens: 150
}))
