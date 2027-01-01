import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import * as z from 'zod'
import { defineEntry, type Entry, entries } from './index.ts'

type JsonSchema = z.core.JSONSchema.BaseSchema

/** `z.int()` alone already carries the limits of safe integers: those of the type, not a choice. */
const isBounded = (...limits: (number | boolean | undefined)[]) =>
  limits.some((limit) => typeof limit === 'number' && Math.abs(limit) !== Number.MAX_SAFE_INTEGER)

/**
 * The fields of an input that take a text of any length or a number of any
 * size, by their path. Read on the JSON Schema of what a caller sends, where a
 * field Zod cannot describe (any, unknown, custom) comes out without a type:
 * nothing says it is bounded, so it is reported too.
 */
function unboundedFields(input: z.ZodType): string[] {
  const visit = (schema: JsonSchema | boolean, path: string): string[] => {
    if (typeof schema === 'boolean') return schema ? [path] : []
    if (schema.enum || schema.const !== undefined) return []
    const variants = schema.anyOf ?? schema.oneOf
    if (variants) return variants.flatMap((variant) => visit(variant, path))
    switch (schema.type) {
      case 'boolean':
      case 'null':
        return []
      case 'string':
        return schema.maxLength === undefined ? [path] : []
      case 'number':
      case 'integer':
        return isBounded(schema.minimum, schema.exclusiveMinimum) &&
          isBounded(schema.maximum, schema.exclusiveMaximum)
          ? []
          : [path]
      case 'array':
        return [
          ...(schema.prefixItems ?? []).flatMap((item, index) => visit(item, `${path}[${index}]`)),
          ...(schema.items === undefined
            ? []
            : [schema.items].flat().flatMap((item) => visit(item, `${path}[]`))),
        ]
      case 'object':
        return [
          ...Object.entries(schema.properties ?? {}).flatMap(([name, field]) =>
            visit(field, path ? `${path}.${name}` : name),
          ),
          ...(schema.propertyNames ? visit(schema.propertyNames, `${path}{key}`) : []),
          ...(schema.additionalProperties === undefined
            ? []
            : visit(schema.additionalProperties, `${path}{}`)),
        ]
      default:
        return [path]
    }
  }
  return visit(z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' }), '')
}

test('every text and every number an entry takes is bounded', () => {
  const unbounded = entries.flatMap((entry) =>
    unboundedFields(entry.input).map((field) => `unbounded_field: ${entry.entryName} ${field}`),
  )
  assert.deepEqual(unbounded, [])
})

test('a field without a bound is found, wherever it hides', () => {
  for (const [field, path] of [
    [z.string(), 'field'],
    [z.string().min(1).optional(), 'field'],
    [z.string().regex(/^a+$/).nullable(), 'field'],
    [z.string().transform(Number), 'field'],
    [z.number(), 'field'],
    [z.number().min(0), 'field'],
    [z.number().max(10), 'field'],
    [z.int(), 'field'],
    [z.int().positive(), 'field'],
    [z.unknown(), 'field'],
    [z.custom<string>(), 'field'],
    [z.array(z.string()), 'field[]'],
    [z.tuple([z.boolean(), z.string()]), 'field[1]'],
    [z.object({ note: z.string() }), 'field.note'],
    [z.record(z.string().max(5), z.string()), 'field{}'],
    [z.record(z.string(), z.boolean()), 'field{key}'],
    [z.union([z.literal('none'), z.number()]), 'field'],
    [z.discriminatedUnion('kind', [z.object({ kind: z.literal('a'), label: z.string() })]), 'field.label'],
  ] as const)
    assert.deepEqual(unboundedFields(z.object({ field })), [path])
})

test('a bounded field is accepted, and so are closed values', () => {
  const bounded = z.object({
    text: z.string().max(64),
    choice: z.enum(['a', 'b']).nullable(),
    literal: z.literal('a').optional(),
    count: z.int().min(1).max(12),
    quantity: z.int().positive().max(12),
    rate: z.number().gt(0).lt(1),
    flag: z.boolean(),
    list: z.array(z.string().max(5)),
  })
  assert.deepEqual(unboundedFields(bounded), [])
})

/**
 * The queries that answer with all they have, and why none grows with the
 * history of a person. Any other one that holds a collection answers a page at
 * a time.
 */
const WITHOUT_PAGES: Readonly<Record<string, string>> = {
  'instruments.search': 'the few best answers of two public sources, nothing a person recorded',
  'instrument.venues': 'the places one fund is quoted, nothing a person recorded',
  accounts: 'the vocabulary of the person: they open each account themselves',
  cards: 'the vocabulary of the person: they declare each card themselves',
  categories: 'the vocabulary of the person: they name each category themselves',
  actors: 'the vocabulary of the person: they name each actor themselves',
  'card-statements': 'one line a month, for one card',
  'account.daily-balance': 'one line per day and per account, within the window it is asked for',
  commitments: 'the person declares each commitment themselves',
  'commitment.names': 'the person declares each commitment themselves',
  'financing.schedule': 'one contract, 1,600 lines at most',
  'claims.open': 'what is still owed: each leaves the list once it is paid back or written off',
  assets: 'the person follows each asset themselves',
  portfolio: 'one line per asset held and per account',
  'portfolio.history': 'one point per day, within the window it is asked for',
  'asset.price-history': 'one point per day, within the window it is asked for',
}

/** The gestures and queries packages/core still serves: an entry to come is known by its name there. */
const { entries: toCome } = JSON.parse(
  readFileSync(new URL('../../../architecture/legacy.json', import.meta.url), 'utf8'),
) as { entries: string[] }

/**
 * The collections of an output that come whole, by their path: a list, or an
 * object keyed by what it holds. One is paged when `next`, which says where the
 * following page starts, stands beside it; what a page holds is not looked into.
 *
 * Read on the JSON Schema, where a field Zod cannot describe (custom, unknown,
 * a Map) comes out as anything: a collection hidden there is not seen.
 */
function wholeCollections(output: z.ZodType): string[] {
  const root = z.toJSONSchema(output, { io: 'output', unrepresentable: 'any' })
  const visit = (schema: JsonSchema | boolean, path: string, within: readonly string[] = []): string[] => {
    if (typeof schema === 'boolean') return []
    const shared = schema.$ref?.replace('#/$defs/', '')
    if (shared) {
      const definition = within.includes(shared) ? undefined : root.$defs?.[shared]
      return definition ? visit(definition, path, [...within, shared]) : []
    }
    const inside = (field: JsonSchema | boolean, step: string) => visit(field, path + step, within)
    const variants = schema.anyOf ?? schema.oneOf ?? schema.allOf
    if (variants) return variants.flatMap((variant) => inside(variant, ''))
    if (schema.type === 'array') {
      const fixed = (schema.prefixItems ?? []).flatMap((item, index) => inside(item, `[${index}]`))
      return schema.items ? [`${path}[]`] : fixed
    }
    if (schema.type !== 'object') return []
    const { next, ...fields } = schema.properties ?? {}
    const keyed = schema.additionalProperties && !(schema.propertyNames as JsonSchema | undefined)?.enum
    return [
      ...(keyed ? [`${path}{}`] : []),
      ...Object.entries(fields).flatMap(([name, field]) => {
        const step = path ? `.${name}` : name
        return inside(field, step).filter((found) => !next || found !== `${path}${step}[]`)
      }),
    ]
  }
  return visit(root, '')
}

const withoutPages = (checked: readonly Entry[]) =>
  checked
    .filter(({ kind, entryName }) => kind === 'query' && !Object.hasOwn(WITHOUT_PAGES, entryName))
    .flatMap(({ entryName, output }) =>
      wholeCollections(output).map((path) => `collection_without_pagination: ${entryName} ${path}`),
    )

test('a query that answers with a collection pages it, or is listed here with its reason', () => {
  assert.deepEqual(withoutPages(entries), [])
})

test('the list of those reasons holds only queries that need one, there or still to come', () => {
  const needless = Object.keys(WITHOUT_PAGES).filter((name) => {
    const entry = entries.find(({ entryName }) => entryName === name)
    return entry ? !wholeCollections(entry.output).length : !toCome.includes(name)
  })
  assert.deepEqual(needless, [])
})

test('a query answering with its whole history is refused, a gesture is not concerned', () => {
  const history = (kind: Entry['kind']) =>
    defineEntry({
      name: 'history',
      kind,
      access: 'owner',
      input: z.object({}),
      output: z.object({ checks: z.array(z.string()) }),
      run: async () => ({ checks: [] }),
    })
  assert.deepEqual(withoutPages([history('query')]), ['collection_without_pagination: history checks[]'])
  assert.deepEqual(withoutPages([history('gesture')]), [])
})

test('a collection that comes whole is found, wherever it hides', () => {
  const rows = z.array(z.string())
  for (const [output, ...paths] of [
    [rows, '[]'],
    [z.array(rows), '[]'],
    [rows.nullable(), '[]'],
    [z.object({ rows: rows.optional() }), 'rows[]'],
    [z.object({ account: z.object({ rows }) }), 'account.rows[]'],
    [z.object({ rows, others: rows }), 'rows[]', 'others[]'],
    [z.record(z.string(), z.string()), '{}'],
    [z.object({ byDay: z.record(z.string(), z.string()) }), 'byDay{}'],
    [z.tuple([z.string(), rows]), '[1][]'],
    [z.union([z.object({ state: z.literal('none') }), z.object({ rows })]), 'rows[]'],
    [z.object({ page: z.object({ rows }).meta({ id: 'Shared' }) }), 'page.rows[]'],
    [z.object({ next: z.string().nullable(), account: z.string() }).or(rows), '[]'],
    [z.object({ page: z.object({ next: z.string().nullable() }), rows }), 'rows[]'],
    [z.object({ rows, next: z.string().nullable(), kept: z.object({ rows }) }), 'kept.rows[]'],
  ] as const)
    assert.deepEqual(wholeCollections(output), paths, JSON.stringify(paths))
})

test('a page is accepted, with what its lines hold, and so is what has a size of its own', () => {
  const line = z.object({ note: z.string(), shares: z.array(z.string()) })
  for (const output of [
    z.object({ checks: z.array(line), next: z.string().nullable() }),
    z.object({ checks: z.array(line), next: z.string().optional() }),
    z.object({ page: z.object({ checks: z.array(line), next: z.string().nullable() }) }),
    z.tuple([z.string(), z.string()]),
    z.record(z.enum(['expense', 'income']), z.string()),
    z.object({ amount: z.string(), currency: z.string() }).nullable(),
    z.void(),
  ])
    assert.deepEqual(wholeCollections(output), [])
})
