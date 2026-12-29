import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as z from 'zod'
import { entries } from './index.ts'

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
