import { appendFile, readFile } from 'node:fs/promises'

/**
 * A log holds identifiers, never what a person entered. A case names what it
 * enters under `traced`, and at the end of the run nothing the servers wrote
 * may say it: personal_data_in_logs. The values are chosen to be found: an
 * amount no other case uses, words without accent or space, that no encoding
 * hides.
 */

const FILE = 'traced.txt'

/** Notes what a case entered, one value per line, in the folder of the run. */
export async function traceEntered(folder: string, values: string[]): Promise<void> {
  await appendFile(`${folder}/${FILE}`, values.map((value) => `${value}\n`).join(''))
}

/** What the cases of the run entered, each value once. */
export async function tracedValues(folder: string): Promise<string[]> {
  const text = await readFile(`${folder}/${FILE}`, 'utf8').catch(() => '')
  return [...new Set(text.split('\n').filter(Boolean))]
}

/** Whether a line says a value: a text in any case, an amount with any separators, or in cents. */
function says(line: string, value: string): boolean {
  const [, units, cents] = /^(\d+)\.(\d{2})$/.exec(value) ?? []
  if (!units) return line.toLowerCase().includes(value.toLowerCase())
  const grouped = units.replace(/\B(?=(\d{3})+$)/g, "[\\s.,']?")
  return new RegExp(`(?<!\\d)${grouped}[.,]?${cents}`).test(line)
}

/** What the output of each server says of the values entered. A search that looked at nothing is a problem too. */
export function logProblems(outputs: Record<string, string>, entered: string[]): string[] {
  const servers = Object.entries(outputs)
  if (!entered.length)
    return ['personal_data_in_logs cannot be judged: no case of the run says what it entered, under `traced`']
  if (!servers.length) return ['personal_data_in_logs cannot be judged: the output of no server was kept']
  return servers.flatMap(([server, output]) => {
    if (!output)
      return [`personal_data_in_logs ${server}: nothing of its output was kept, so nothing was searched`]
    return output
      .split('\n')
      .flatMap((line, index) =>
        entered
          .filter((value) => says(line, value))
          .map(
            (value) =>
              `personal_data_in_logs ${server}, line ${index + 1}, says "${value}": ${line.slice(0, 300)}`,
          ),
      )
  })
}
