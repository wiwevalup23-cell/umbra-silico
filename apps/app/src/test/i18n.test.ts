import { describe, expect, it, vi } from 'vitest'
import {
  createTranslator,
  defaultLocale,
  detectLocale,
  interpolate,
  isLocale,
  localeLabels,
  locales,
} from '@/shared/i18n'
import { en, enPlurals } from '@/shared/i18n/en'
import { ru, ruPlurals } from '@/shared/i18n/ru'

describe('dictionaries', () => {
  it('translates every key in every locale', () => {
    // `ru` is typed as Dictionary, so a missing key is already a compile
    // error; this catches the other half — a key present but left empty.
    for (const locale of locales) {
      const { t } = createTranslator(locale)

      for (const key of Object.keys(en) as Array<keyof typeof en>) {
        expect({ locale, key, value: t(key).trim() }).toEqual({
          locale,
          key,
          value: expect.stringMatching(/.+/),
        })
      }
    }
  })

  it('has no key that is still the English text in Russian', () => {
    // Brand names and shared symbols are legitimately identical; anything
    // longer that matches exactly is an untranslated leftover.
    const suspicious = (Object.keys(en) as Array<keyof typeof en>).filter(
      (key) => en[key] === ru[key] && en[key].length > 3,
    )

    expect(suspicious).toEqual([])
  })

  it('keeps the same placeholders on both sides of a translation', () => {
    const placeholders = (value: string) =>
      [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()

    for (const key of Object.keys(en) as Array<keyof typeof en>) {
      expect({ key, params: placeholders(ru[key]) }).toEqual({
        key,
        params: placeholders(en[key]),
      })
    }
  })

  it('labels every supported locale in its own language', () => {
    for (const locale of locales) {
      expect(localeLabels[locale].trim()).not.toBe('')
    }
  })

  it('carries no key the app never asks for', () => {
    // Eleven had accumulated: `editor.moreTools` from before the one drawer
    // became two panels, `editor.blockActions` and `editor.insertBlock` from
    // before the block handle got its own `block.*` namespace, and so on.
    // Each one cost a translator a decision about a string nobody would read.
    // `shared` counts: presentation helpers there hold the key rather than the
    // sentence, so `note-templates.ts` is where `template.*` is spelled out.
    // The dictionaries are excluded, or every key would find itself.
    const sources = import.meta.glob<string>(
      [
        '/src/app/**/*.{ts,tsx}',
        '/src/ui/**/*.{ts,tsx}',
        '/src/viewmodel/**/*.{ts,tsx}',
        '/src/shared/**/*.{ts,tsx}',
        '!/src/shared/i18n/**',
      ],
      { eager: true, import: 'default', query: '?raw' },
    )
    const code = Object.values(sources).join('\n')

    const unused = (Object.keys(en) as Array<keyof typeof en>).filter((key) => {
      if (code.includes(`'${key}'`)) {
        return false
      }

      // A handful are only ever reached through a template — `editor.align`
      // followed by the alignment name — so the literal the code spells out is
      // the prefix up to where the interpolation starts.
      const prefix = /^(.*?[a-z])[A-Z0-9]/.exec(key)

      return !(prefix && code.includes(`t(\`${prefix[1]}`))
    })

    expect(unused).toEqual([])
  })
})

describe('interpolation', () => {
  it('substitutes named parameters', () => {
    expect(interpolate('Move “{title}” to {folder}', { title: 'Notes', folder: 'Work' })).toBe(
      'Move “Notes” to Work',
    )
  })

  it('leaves an unknown placeholder visible instead of blanking it', () => {
    // A silent empty string would ship a broken sentence; the raw token is at
    // least obvious in review.
    expect(interpolate('Hello {name}', {})).toBe('Hello {name}')
  })
})

describe('plurals', () => {
  it('uses English one/other', () => {
    const { plural } = createTranslator('en')

    expect(plural('library.noteCount', 1)).toBe('1 note')
    expect(plural('library.noteCount', 2)).toBe('2 notes')
    expect(plural('library.noteCount', 0)).toBe('0 notes')
  })

  it('uses all three Russian forms', () => {
    const { plural } = createTranslator('ru')

    expect(plural('library.noteCount', 1)).toBe('1 заметка')
    expect(plural('library.noteCount', 3)).toBe('3 заметки')
    expect(plural('library.noteCount', 5)).toBe('5 заметок')
    expect(plural('library.noteCount', 21)).toBe('21 заметка')
    expect(plural('library.noteCount', 11)).toBe('11 заметок')
  })

  it('defines the forms Russian actually needs for every plural key', () => {
    for (const key of Object.keys(enPlurals) as Array<keyof typeof enPlurals>) {
      const forms = ruPlurals[key]

      expect({ key, one: !!forms.one, few: !!forms.few, many: !!forms.many }).toEqual({
        key,
        one: true,
        few: true,
        many: true,
      })
    }
  })
})

describe('locale detection', () => {
  it('picks a supported language from the browser preferences', () => {
    expect(detectLocale(['ru-RU', 'en-US'])).toBe('ru')
    expect(detectLocale(['en-GB'])).toBe('en')
  })

  it('skips unsupported languages rather than failing', () => {
    expect(detectLocale(['de-DE', 'fr', 'ru'])).toBe('ru')
    expect(detectLocale(['de-DE'])).toBe(defaultLocale)
    expect(detectLocale([])).toBe(defaultLocale)
  })

  it('guards stored values', () => {
    expect(isLocale('ru')).toBe(true)
    expect(isLocale('klingon')).toBe(false)
    expect(isLocale(null)).toBe(false)
  })
})

describe('date formatting', () => {
  it('formats with the active locale and survives a bad value', () => {
    const russian = createTranslator('ru').formatDateTime('2026-07-27T10:20:00.000Z', {
      dateStyle: 'long',
    })

    expect(russian).toContain('2026')
    expect(createTranslator('en').formatDateTime('not a date')).toBe('not a date')
  })

  it('matches Date.prototype.toLocaleString across locales, defaults, timeZones and option sets', () => {
    const iso = '2026-07-27T10:20:05.000Z'
    const parsed = new Date(iso)
    const optionCases: Array<Intl.DateTimeFormatOptions | undefined> = [
      undefined,
      {},
      { timeZone: 'UTC' },
      { timeZone: 'America/New_York', hour12: true },
      { dateStyle: 'long' },
      { timeStyle: 'short' },
      { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' },
      { hour: '2-digit', minute: '2-digit', hour12: false },
      { day: '2-digit', month: 'short' },
      { day: '2-digit', month: '2-digit', year: '2-digit' },
      { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' },
    ]

    for (const locale of locales) {
      const { formatDateTime } = createTranslator(locale)

      for (const options of optionCases) {
        expect(formatDateTime(iso, options)).toBe(parsed.toLocaleString(locale, options))
      }

      // Omitting options must retain both date and time, not collapse to date-only.
      const defaultFormatted = formatDateTime(iso)
      expect(defaultFormatted).toBe(parsed.toLocaleString(locale))
      expect(defaultFormatted).not.toBe(new Intl.DateTimeFormat(locale).format(parsed))
    }

    // Switching locales and time zones produces distinct localized output.
    const ruLong = createTranslator('ru').formatDateTime(iso, {
      dateStyle: 'long',
      timeZone: 'UTC',
    })
    const enLong = createTranslator('en').formatDateTime(iso, {
      dateStyle: 'long',
      timeZone: 'UTC',
    })
    const utcTime = createTranslator('en').formatDateTime(iso, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'UTC',
    })
    const tokyoTime = createTranslator('en').formatDateTime(iso, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Tokyo',
    })

    expect(ruLong).not.toBe(enLong)
    expect(utcTime).toBe('10:20')
    expect(tokyoTime).toBe('19:20')
  })

  it('reuses Intl.DateTimeFormat for equivalent options and bounds cache growth', () => {
    const RealDateTimeFormat = Intl.DateTimeFormat
    let constructions = 0
    const spy = vi
      .spyOn(Intl, 'DateTimeFormat')
      .mockImplementation(function (
        this: Intl.DateTimeFormat,
        ...args: ConstructorParameters<typeof Intl.DateTimeFormat>
      ) {
        constructions += 1
        return new RealDateTimeFormat(...args)
      } as unknown as typeof Intl.DateTimeFormat)

    try {
      const ruTranslator = createTranslator('ru')
      const enTranslator = createTranslator('en')
      const iso = '2026-07-27T10:20:05.000Z'

      // Unique option combination (not touched by earlier tests) to verify 1st-hit creation
      // followed by reuse across reordered keys and explicit undefined fields.
      const first = ruTranslator.formatDateTime(iso, {
        day: '2-digit',
        month: 'long',
        timeZone: 'Atlantic/Reykjavik',
      })
      const countAfterFirst = constructions
      expect(countAfterFirst).toBe(1)

      const second = ruTranslator.formatDateTime(iso, {
        timeZone: 'Atlantic/Reykjavik',
        month: 'long',
        day: '2-digit',
        year: undefined,
      })
      expect(second).toBe(first)
      expect(constructions).toBe(1)

      // Different locale uses its own formatter entry.
      enTranslator.formatDateTime(iso, {
        day: '2-digit',
        month: 'long',
        timeZone: 'Atlantic/Reykjavik',
      })
      expect(constructions).toBe(2)

      // Exceeding the 64-entry cache bound evicts the least-recently-used entry
      // rather than growing without limit.
      const distinctZones = [
        'Etc/GMT-12', 'Etc/GMT-11', 'Etc/GMT-10', 'Etc/GMT-9', 'Etc/GMT-8',
        'Etc/GMT-7', 'Etc/GMT-6', 'Etc/GMT-5', 'Etc/GMT-4', 'Etc/GMT-3',
        'Etc/GMT-2', 'Etc/GMT-1', 'Etc/GMT+1', 'Etc/GMT+2', 'Etc/GMT+3',
        'Etc/GMT+4', 'Etc/GMT+5', 'Etc/GMT+6', 'Etc/GMT+7', 'Etc/GMT+8',
        'Etc/GMT+9', 'Etc/GMT+10', 'Etc/GMT+11', 'Etc/GMT+12',
      ]
      const styles: Array<Intl.DateTimeFormatOptions['hour']> = ['numeric', '2-digit']
      const minutes: Array<Intl.DateTimeFormatOptions['minute']> = ['numeric', '2-digit']

      let generated = 0
      for (const timeZone of distinctZones) {
        for (const hour of styles) {
          for (const minute of minutes) {
            if (generated >= 70) break
            ruTranslator.formatDateTime(iso, { hour, minute, timeZone })
            generated += 1
          }
        }
      }

      const countBeforeEvictedReplay = constructions
      // The very first entry (Atlantic/Reykjavik, ru) must have been evicted after 70 distinct keys.
      ruTranslator.formatDateTime(iso, {
        day: '2-digit',
        month: 'long',
        timeZone: 'Atlantic/Reykjavik',
      })
      expect(constructions).toBe(countBeforeEvictedReplay + 1)
    } finally {
      spy.mockRestore()
    }
  })
})
