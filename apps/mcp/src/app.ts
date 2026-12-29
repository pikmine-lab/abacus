import { contextFor } from '@abacus/application'
import { createMcpExpressApp } from '@modelcontextprotocol/express'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler } from '@modelcontextprotocol/server'
import type { NextFunction, Request, Response } from 'express'
import { protect, protectedResourceMetadata, protectedResourceMetadataPath, userIdOf } from './auth.ts'
import { buildServer } from './server.ts'

// Both protocol eras are served: most clients (Cursor, VS Code, Codex by
// default) still open with the 2025 `initialize` handshake, and the token
// check in front of the handler is the same for either. The server is built
// anew for each request, so a call reads the person's day once and keeps it.
const handler = createMcpHandler(async ({ authInfo }) => buildServer(await contextFor(userIdOf(authInfo))))

/**
 * The longest request body read, in bytes. It bounds what is held before the
 * token check, which runs once the body is in. The largest calls the tools are
 * made for, a thirty-year plan restated line by line or a batch of three
 * hundred annotated movements, leave a third of it free.
 */
export const MAX_REQUEST_BYTES = 100 * 1024

export function createApp() {
  // Behind Traefik the Host header is the public domain: without it in the
  // allowed list, the built-in DNS-rebinding protection answers 403 to everyone.
  const allowedHosts = (process.env.MCP_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean)
  const jsonLimit = `${MAX_REQUEST_BYTES}b`
  const app = createMcpExpressApp(
    allowedHosts.length > 0 ? { host: '0.0.0.0', allowedHosts, jsonLimit } : { jsonLimit },
  )

  // Served at the path the 401 challenge names and at the origin root, the
  // fallback a client probes when it does not read the challenge. Public and
  // static, so any origin may read it.
  app.get([protectedResourceMetadataPath, '/.well-known/oauth-protected-resource'], (_req, res) => {
    res.set('Access-Control-Allow-Origin', '*').json(protectedResourceMetadata)
  })

  // The JSON body is already parsed by the Express app, so it travels beside
  // the request rather than in it; the token check needs only the headers.
  // A body of another type is left to the handler, hence the same limit there.
  const node = toNodeHandler(
    {
      fetch: (request, options) =>
        protect((req, authInfo) => handler.fetch(req, { ...options, authInfo }))(request),
    },
    { maxRequestBodySize: MAX_REQUEST_BYTES },
  )
  app.all('/mcp', (req, res) => void node(req, res, req.body))

  // The handler refuses a body too large as a JSON-RPC error; so does the JSON
  // parser here, where Express would answer an HTML page.
  app.use((error: { type?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (error.type !== 'entity.too.large') return next(error)
    const message = `Payload Too Large: Request body must not exceed ${MAX_REQUEST_BYTES} bytes`
    res.status(413).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null })
  })
  return app
}
