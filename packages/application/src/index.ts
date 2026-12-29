/**
 * What a person can do and read, one entry per gesture and per query: the only
 * way in for the web app and the MCP server.
 */
export {
  type CalendarDate,
  REFUSAL_CODES,
  Refusal,
  type RefusalCode,
  type TimeZone,
} from '@abacus/platform'
export { type Access, type Context, defineEntry, type Entry, type Scope } from './entry.ts'
