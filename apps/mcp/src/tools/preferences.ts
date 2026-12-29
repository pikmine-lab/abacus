import {
  type Context,
  preferences,
  setLanguage,
  setRankingView,
  setReading,
  setTimeZone,
} from '@abacus/application'
import { LANGUAGES, RANKING_VIEWS, READINGS } from '@abacus/application/vocabulary'
import type { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import { fail, ok, run } from './shared.ts'

export function registerPreferenceTools(server: McpServer, context: Context): void {
  server.registerTool(
    'manage_preferences',
    {
      description:
        "What the user has settled once and never has to say again. reading: which of the two readings of a month they count in, and therefore what analyze_flows and list_movements answer in when no reading is passed. rankingView: how the web app's Analyse screen draws its ranking; it changes no figure and nothing you read. language: the language the web app speaks to the user; it never translates their data, and you keep talking to them in whatever language they use with you. timeZone: where the user lives by the clock, which decides what day it is for them, and so what every tool here calls today: the day an entry without a date takes, what is due or late, the current month. It moves no date already declared. Actions: show (all four, as they are right now), update (only what the user says they want from now on; pass only that one). Read it before presenting figures you did not choose a reading for, so you can name the one they are in. Never update reading to make one question easier: it changes every later answer, and the user did not ask for that. Changing any of them moves nothing in the ledger.",
      inputSchema: z.object({
        action: z.enum(['show', 'update']),
        reading: z
          .enum(READINGS)
          .optional()
          .describe(
            'update: cash, every movement counts on the day the money moved, which is what the bank statement says. accrual, a movement attached to another month counts in that month, which is what makes a month comparable to the next when a salary lands late or a rent is paid ahead',
          ),
        rankingView: z
          .enum(RANKING_VIEWS)
          .optional()
          .describe(
            'update: strip, the period as one bar cut into shares with the list and each share in percent underneath. bars, one bar per line, which compares neighbouring lines more finely',
          ),
        language: z
          .enum([...LANGUAGES, 'browser'])
          .optional()
          .describe(
            `update: ${LANGUAGES.join(', ')}, the web app speaks that language whatever the browser says. browser, the choice is handed back and the web app follows the language the browser asks for. show answers null for browser`,
          ),
        timeZone: z
          .string()
          .optional()
          .describe(
            'update: the IANA name of the time zone, a region and a city (Europe/Paris, America/New_York), or UTC. Never an offset such as UTC+2, nor an abbreviation. show answers the time zone of the server while the user has chosen none',
          ),
      }),
    },
    async (a) =>
      run(async () => {
        if (a.action === 'show') return ok(await preferences(context, {}))
        if (!a.reading && !a.rankingView && !a.language && a.timeZone === undefined)
          return fail(
            `Say what to settle: reading (cash or accrual), rankingView (strip or bars), language (${LANGUAGES.join(', ')} or browser) or timeZone (a name such as Europe/Paris).`,
          )
        // First, because it is the only one that can be refused: nothing else
        // is settled when it is.
        if (a.timeZone !== undefined) await setTimeZone(context, { timeZone: a.timeZone })
        if (a.reading) await setReading(context, { reading: a.reading })
        if (a.rankingView) await setRankingView(context, { rankingView: a.rankingView })
        if (a.language) await setLanguage(context, { language: a.language === 'browser' ? null : a.language })
        return ok(await preferences(context, {}))
      }),
  )
}
