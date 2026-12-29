import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** Lets a page call what a file exports: a file of actions opens on it. */
const SERVED = /^'use server'$/m

/**
 * What the web offers, as the web driver names it: every server action the
 * app exports, and every screen (`screen:<route>`, a dynamic segment kept as
 * written). The inventory guard compares the inventory to it. `src` is the
 * folder of the app's code, another one in the test of this reading.
 */
export function webSurface(src = fileURLToPath(new URL('../src/', import.meta.url))): {
  elements: string[]
} {
  const files = readdirSync(`${src}lib/actions`, { recursive: true }) as string[]
  const actions = ['actions.ts', ...files.filter((f) => f.endsWith('.ts')).map((f) => `actions/${f}`)]
    .map((file) => readFileSync(`${src}lib/${file}`, 'utf8'))
    .filter((content) => SERVED.test(content))
    .flatMap((content) => [...content.matchAll(/^export async function (\w+Action)\b/gm)])
    .map(([, name]) => name as string)
  const screens = (readdirSync(`${src}app`, { recursive: true }) as string[])
    .filter((path) => /(^|\/)page\.tsx$/.test(path) && !path.startsWith('api/'))
    .map((path) => {
      const route = path
        .replace(/(^|\/)page\.tsx$/, '')
        .split('/')
        .filter((segment) => segment && !/^\(.+\)$/.test(segment))
        .join('/')
      return `screen:/${route}`
    })
  return { elements: [...actions, ...screens] }
}
