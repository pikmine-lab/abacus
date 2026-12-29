/**
 * The places whose time zone changed name, former name first. Firefox gives the
 * current names; Chrome gives the former ones, as does Node, whose name is the
 * one saved. Taken from the IANA database: every name of its `zone.tab` that
 * Node reads as another. Only what is shown, searched and compared goes through
 * here: what is saved stays the name the server knows.
 */
export const RENAMED: Record<string, string> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Coral_Harbour': 'America/Atikokan',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
}

const FORMER = new Map(Object.entries(RENAMED).map(([former, current]) => [current, former]))

/** The current name of a time zone, the one it is shown and compared under. */
export const currentName = (timeZone: string): string => RENAMED[timeZone] ?? timeZone

/** Every name a time zone may be searched by, the current one first. */
export function namesOf(timeZone: string): string[] {
  const current = currentName(timeZone)
  const former = FORMER.get(current)
  return former ? [current, former] : [current]
}
