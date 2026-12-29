import type { Page } from 'playwright'

/**
 * Whether a page still lives, read once a step timed out on it. Playwright
 * waits for two frames before it clicks, so a page that stops rendering and one
 * whose script is stuck fail with the same words: this tells them apart. It
 * holds counts and the first line of the page's own errors, nothing else.
 */
export async function pulseOf(page: Page, errors: string[]): Promise<string> {
  const thrown = errors.length
    ? `errors: ${errors.map((e) => e.split('\n')[0]?.slice(0, 200)).join(' | ')}`
    : 'no error'
  const read = page
    .evaluate(
      () =>
        new Promise<string>((resolve) => {
          // Typed here: the use case suite compiles this file without the browser's types.
          const view = globalThis as unknown as {
            requestAnimationFrame(callback: () => void): number
            document: { visibilityState: string }
          }
          let frames = 0
          let timers = 0
          const frame = () => {
            frames++
            view.requestAnimationFrame(frame)
          }
          view.requestAnimationFrame(frame)
          const timer = setInterval(() => timers++, 20)
          setTimeout(() => {
            clearInterval(timer)
            resolve(`${frames} frames and ${timers} timers in 500 ms, ${view.document.visibilityState}`)
          }, 500)
        }),
    )
    .catch(() => 'it could not be read')
  let limit: NodeJS.Timeout | undefined
  const silent = new Promise<string>((resolve) => {
    limit = setTimeout(resolve, 2000, 'its script did not answer within 2 s')
  })
  const state = await Promise.race([read, silent])
  clearTimeout(limit)
  return `${state}, ${thrown}`
}
