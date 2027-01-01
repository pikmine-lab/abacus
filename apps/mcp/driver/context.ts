import type { RefusalCode } from '@abacus/application'
import { recordExercised } from '@abacus/use-case-language'
import type { Client } from '@modelcontextprotocol/client'
import { REFUSALS } from '../src/refusals.ts'

export type Arguments = Record<string, unknown>

/** A tool that answered with an error: the server refused the call, as opposed to failing to answer. */
export class ToolRefusal extends Error {
  /** The code the server gives of the refusal, once the gesture refuses by code. */
  readonly code: RefusalCode | undefined

  constructor(message: string, code?: RefusalCode) {
    super(message)
    this.code = code
  }
}

/** What every MCP step module gets: the tools of the server, called as an AI client calls them. */
export interface McpContext {
  /** The address of the MCP endpoint, for what happens before any tool: the access itself. */
  url: string
  /** Calls a tool and answers its JSON; an error reply throws its text as a ToolRefusal. Notes the tool and its action. */
  call<T>(tool: string, args: Arguments): Promise<T>
  /** Calls a batch tool, which answers line by line: a failed line throws its error as a ToolRefusal. */
  batch(tool: string, args: Arguments): Promise<void>
}

/** The code of the refusal a line of a batch was answered with: the line only carries its text. */
const codeOf = (text: string | undefined) =>
  (Object.keys(REFUSALS) as RefusalCode[]).find((code) => REFUSALS[code] === text)

/** The code a gesture is refused with, null once it is done. Any other failure is thrown. */
export async function refusalOf(gesture: Promise<unknown>): Promise<RefusalCode | null> {
  try {
    await gesture
    return null
  } catch (error) {
    if (error instanceof ToolRefusal && error.code) return error.code
    throw error
  }
}

export function mcpContext(client: Client, url: string, timeoutMs: number): McpContext {
  async function call<T>(tool: string, args: Arguments): Promise<T> {
    await recordExercised({ driver: 'mcp', name: tool, action: args.action as string | undefined })
    const reply = (await client.callTool({ name: tool, arguments: args }, { timeout: timeoutMs })) as {
      isError?: boolean
      content: { type: string; text: string }[]
      _meta?: { code?: RefusalCode }
    }
    const text = reply.content.map((c) => c.text).join('\n')
    if (reply.isError) throw new ToolRefusal(text, reply._meta?.code)
    return JSON.parse(text) as T
  }
  return {
    url,
    call,
    async batch(tool, args) {
      const { results } = await call<{ results: { ok: boolean; error?: string }[] }>(tool, args)
      const failed = results.find((r) => !r.ok)
      if (failed) throw new ToolRefusal(failed.error ?? 'refused', codeOf(failed.error))
    },
  }
}
