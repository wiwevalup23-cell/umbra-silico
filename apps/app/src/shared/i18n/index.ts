import { en, enPlurals, type Dictionary, type PluralDictionary } from '@/shared/i18n/en'
import { ru, ruPlurals } from '@/shared/i18n/ru'
import { interpolate, selectPluralForm } from '@/shared/i18n/translate'
import { isLocale, locales, type Locale, type MessageParams } from '@/shared/i18n/types'

export type { Dictionary, MessageKey, PluralDictionary, PluralKey } from '@/shared/i18n/en'
export type { Locale, MessageParams, PluralMessage } from '@/shared/i18n/types'
export { isLocale, localeLabels, locales } from '@/shared/i18n/types'
export { interpolate, selectPluralForm } from '@/shared/i18n/translate'

export const defaultLocale: Locale = 'en'

const dictionaries: Record<Locale, Dictionary> = { en, ru }
const pluralDictionaries: Record<Locale, PluralDictionary> = {
  en: enPlurals,
  ru: ruPlurals,
}

// Per ECMA-402 ToDateTimeOptions("any", "all"), Date.prototype.toLocaleString
// fills in both date and time components when neither component fields nor
// dateStyle/timeStyle are supplied. Passing bare `undefined` to
// Intl.DateTimeFormat would drop the time portion.
const defaultDateTimeOptions: Readonly<Intl.DateTimeFormatOptions> = {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
}

const explicitDateTimeOptionKeys: ReadonlyArray<keyof Intl.DateTimeFormatOptions> = [
  'weekday',
  'year',
  'month',
  'day',
  'dayPeriod',
  'hour',
  'minute',
  'second',
  'fractionalSecondDigits',
  'dateStyle',
  'timeStyle',
]

const maxDateFormatterCacheSize = 64
const dateFormatterCache = new Map<string, Intl.DateTimeFormat>()
let lastDateFormatterKey: string | null = null

function hasExplicitDateOrTimeOption(options: Intl.DateTimeFormatOptions): boolean {
  for (const key of explicitDateTimeOptionKeys) {
    if (options[key] !== undefined) {
      return true
    }
  }

  return false
}

function buildDateFormatterCacheKey(
  locale: Locale,
  options?: Intl.DateTimeFormatOptions,
): string {
  if (!options) {
    return locale
  }

  const definedEntries: Array<[string, unknown]> = []

  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined) {
      definedEntries.push([key, value])
    }
  }

  if (definedEntries.length === 0) {
    return locale
  }

  definedEntries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))

  let key = locale

  for (const [optionKey, optionValue] of definedEntries) {
    key += `\u0000${optionKey}=${String(optionValue)}`
  }

  return key
}

function getDateTimeFormatter(
  locale: Locale,
  options?: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const cacheKey = buildDateFormatterCacheKey(locale, options)
  const cached = dateFormatterCache.get(cacheKey)

  if (cached) {
    if (lastDateFormatterKey !== cacheKey) {
      dateFormatterCache.delete(cacheKey)
      dateFormatterCache.set(cacheKey, cached)
      lastDateFormatterKey = cacheKey
    }

    return cached
  }

  const resolvedOptions: Intl.DateTimeFormatOptions =
    options && hasExplicitDateOrTimeOption(options)
      ? options
      : options
        ? { ...options, ...defaultDateTimeOptions }
        : defaultDateTimeOptions

  const formatter = new Intl.DateTimeFormat(locale, resolvedOptions)

  if (dateFormatterCache.size >= maxDateFormatterCacheSize) {
    const oldestKey = dateFormatterCache.keys().next().value

    if (oldestKey !== undefined) {
      dateFormatterCache.delete(oldestKey)
    }
  }

  dateFormatterCache.set(cacheKey, formatter)
  lastDateFormatterKey = cacheKey
  return formatter
}

export type Translator = {
  locale: Locale
  /** Formats a date/time with the active locale. */
  formatDateTime(value: string, options?: Intl.DateTimeFormatOptions): string
  plural(key: keyof PluralDictionary, count: number, params?: MessageParams): string
  t(key: keyof Dictionary, params?: MessageParams): string
}

export function createTranslator(locale: Locale): Translator {
  const dictionary = dictionaries[locale]
  const plurals = pluralDictionaries[locale]

  return {
    formatDateTime(value, options) {
      const parsed = new Date(value)

      return Number.isNaN(parsed.getTime())
        ? value
        : getDateTimeFormatter(locale, options).format(parsed)
    },
    locale,
    plural(key, count, params) {
      return interpolate(selectPluralForm(plurals[key], count, locale), {
        count,
        ...params,
      })
    },
    t(key, params) {
      return interpolate(dictionary[key], params)
    },
  }
}

/**
 * Picks a starting locale from the browser, so a Russian-speaking user is not
 * greeted in English before they find the setting.
 */
export function detectLocale(
  languages: readonly string[] = typeof navigator === 'undefined'
    ? []
    : navigator.languages ?? [navigator.language],
): Locale {
  for (const language of languages) {
    const base = language.toLowerCase().split('-')[0]

    if (isLocale(base)) {
      return base
    }
  }

  return defaultLocale
}

export { locales as supportedLocales }
