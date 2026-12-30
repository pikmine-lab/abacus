import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { type CaseUser, type Driver, recordExercised, type Steps } from '@abacus/use-case-language'
import { type Browser, type BrowserContext, chromium, errors, type Page } from 'playwright'
import { accountsSteps } from './accounts.ts'
import { advancesSteps } from './advances.ts'
import { balanceHistorySteps } from './balance-history.ts'
import { businessSteps } from './business.ts'
import { catalogSteps } from './catalog.ts'
import { commitmentsSteps } from './commitments.ts'
import { type WebEnvironment, webContext } from './context.ts'
import { identitySteps } from './identity.ts'
import { investmentsSteps } from './investments.ts'
import { ledgerSteps } from './ledger.ts'
import { pulseOf } from './pulse.ts'
import { actionNames, actionOf, screenOf } from './record.ts'
import { reportingSteps } from './reporting.ts'
import { venuesSteps } from './venues.ts'

export { moneyOf, type WebEnvironment } from './context.ts'
export { pulseOf } from './pulse.ts'
export { webSurface } from './surface.ts'

/**
 * The web driver: plays each step in a real browser, by Playwright, against the
 * web app the suite serves, the way a person uses it: through the screens,
 * their labels and their roles, never by calling a server action. Each case
 * gets its own browser context, signed in with the case user's cookie, its
 * clock on the suite's day, and every request that is not local cut. What the
 * page really sends is noted for the coverage guards: each server action it
 * calls and each screen it lands on. The steps live in one module per domain.
 *
 * The browser speaks French: the labels are those of the French catalog.
 */

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** A browser of its own, signed in as nobody, in that time zone. */
async function openBrowser(browser: Browser, env: WebEnvironment, timeZone: string): Promise<BrowserContext> {
  // A client address of its own per case: the auth server limits sign-ins
  // and sign-ups per address, read from x-forwarded-for.
  const [a, b, c] = randomBytes(3)
  const context = await browser.newContext({
    locale: 'fr-FR',
    timezoneId: timeZone,
    extraHTTPHeaders: { 'x-forwarded-for': `10.${a}.${b}.${c}` },
  })
  context.setDefaultTimeout(env.timeoutMs)
  // The page's clock moves by the same offset as this process's, which the
  // preloaded module shifted to the suite's day: performance does not move.
  // Playwright's own clock is not used: driven from a process whose Date is
  // shifted, it stops firing the page's timers.
  const offset = Date.now() - (performance.timeOrigin + performance.now())
  await context.addInitScript((shift: number) => {
    const RealDate = Date
    function ShiftedDate(this: unknown, ...args: unknown[]) {
      if (new.target === undefined) return new RealDate(RealDate.now() + shift).toString()
      return Reflect.construct(RealDate, args.length === 0 ? [RealDate.now() + shift] : args, new.target)
    }
    ShiftedDate.prototype = RealDate.prototype
    ShiftedDate.now = () => RealDate.now() + shift
    ShiftedDate.parse = RealDate.parse
    ShiftedDate.UTC = RealDate.UTC
    globalThis.Date = ShiftedDate as unknown as DateConstructor
  }, offset)
  await context.route('**/*', (route) =>
    LOCAL.has(new URL(route.request().url()).hostname) ? route.continue() : route.abort(),
  )
  return context
}

async function signedIn(browser: Browser, env: WebEnvironment, user: CaseUser): Promise<BrowserContext> {
  const context = await openBrowser(browser, env, 'Europe/Paris')
  const host = new URL(env.webUrl).hostname
  await context.addCookies(
    user.cookie.split('; ').map((pair) => {
      const at = pair.indexOf('=')
      return { name: pair.slice(0, at), value: pair.slice(at + 1), domain: host, path: '/' }
    }),
  )
  return context
}

/** A page signed in as a user, in a browser of its own: for a test that looks at the page itself. */
export async function signedInPage(
  env: WebEnvironment,
  user: CaseUser,
): Promise<{ page: Page; close(): Promise<void> }> {
  const browser = await chromium.launch()
  const context = await signedIn(browser, env, user)
  return { page: await context.newPage(), close: () => browser.close() }
}

export function webDriver(env: WebEnvironment): Driver {
  let browser: Browser | undefined
  let actions: Map<string, string> | undefined

  return {
    name: 'web',
    async open(user) {
      browser ??= await chromium.launch()
      const running = browser
      const context = await signedIn(running, env, user)
      const page = await context.newPage()
      actions ??= actionNames(
        fileURLToPath(new URL('../.next/server/server-reference-manifest.json', import.meta.url)),
      )
      const names = actions
      const noted: Promise<void>[] = []
      const note = (name: string) => noted.push(recordExercised({ driver: 'web', name }))
      page.on('request', (request) => {
        const action = actionOf(request.headers(), names)
        if (action) note(action)
      })
      page.on('framenavigated', (frame) => {
        if (frame === page.mainFrame()) note(screenOf(frame.url()))
      })
      const thrown: string[] = []
      page.on('pageerror', (error) => thrown.push(error.message))
      const ctx = webContext(page, env, (timeZone) => openBrowser(running, env, timeZone))
      const steps: Partial<Steps> = {
        ...ledgerSteps(ctx),
        ...accountsSteps(ctx),
        ...balanceHistorySteps(ctx),
        ...commitmentsSteps(ctx),
        ...advancesSteps(ctx),
        ...businessSteps(ctx),
        ...investmentsSteps(ctx),
        ...venuesSteps(ctx),
        ...catalogSteps(ctx),
        ...reportingSteps(ctx),
        ...identitySteps(ctx),
      }

      // A failed step leaves a picture of the screen it failed on, when the
      // suite names a folder for them. One that timed out says whether the page
      // still lived.
      const shots = process.env.ABACUS_CASES_ARTIFACTS
      const pictured = Object.fromEntries(
        Object.entries(steps).map(([name, step]) => [
          name,
          async (...args: unknown[]) => {
            try {
              return await (step as (...a: unknown[]) => Promise<unknown>)(...args)
            } catch (error) {
              if (shots)
                await page
                  .screenshot({ path: `${shots}/${user.id}-${name}.png`, fullPage: true })
                  .catch(() => {})
              if (error instanceof errors.TimeoutError)
                error.message += `\nThe page after the timeout: ${await pulseOf(page, thrown)}`
              throw error
            }
          },
        ]),
      ) as Partial<Steps>

      return {
        steps: pictured,
        async close() {
          await context.close()
          await Promise.all(noted)
        },
      }
    },
    async shutdown() {
      await browser?.close()
    },
  }
}
