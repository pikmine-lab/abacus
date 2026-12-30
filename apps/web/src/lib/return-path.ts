/** One slash, then anything but a second one, a backslash or a control character, which a browser reads as another address. */
const LOCAL_PATH = /^\/(?![/\\])[^\p{Cc}]*$/u

/** The page a form asks to come back to when it is one of the application, `fallback` otherwise. */
export function returnPath(asked: string, fallback: string): string {
  return LOCAL_PATH.test(asked) ? asked : fallback
}
