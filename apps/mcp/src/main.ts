import { catchUpCashEntries } from '@abacus/application'
import { createApp } from './app.ts'

// Before the first answer, and in the way of it: when this fails the server
// stops, the deployment with it, and the web in service stays in place.
await catchUpCashEntries()

const port = Number(process.env.PORT ?? 3000)
createApp().listen(port, () => {
  console.log(`abacus MCP server listening on :${port}/mcp`)
})
