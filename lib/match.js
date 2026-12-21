/**
 * Text matching for "this turn died abnormally" patterns.
 *
 * Matching is the only place model- or provider-authored text is read, and it
 * is also the reason nothing here logs: a matched string may be prompt text.
 * Callers get an index and a code, never the haystack.
 *
 * @module dsh-ir-connect/match
 */

/** Patterns kept from one configuration; more than this is a typo, not a policy. */
export const MAX_PATTERNS = 32

/** Characters kept per pattern. */
export const MAX_PATTERN_CHARS = 200

/** Characters kept from one message when matching. */
export const MAX_HAYSTACK_CHARS = 8000

/**
 * Compile one configured pattern.
 * `/re/flags` is a regular expression; anything else is a case-insensitive
 * substring. An invalid or oversized entry is dropped with a code rather than
 * throwing, because a broken policy must not take the plugin down.
 * @param {unknown} entry
 * @returns {{ ok: true, source: string, test: (text: string) => boolean } | { ok: false, code: string }}
 */
export function compilePattern(entry) {
  if (typeof entry !== 'string') return { ok: false, code: 'not-a-string' }
  const trimmed = entry.trim()
  if (trimmed === '') return { ok: false, code: 'empty' }
  if (trimmed.length > MAX_PATTERN_CHARS) return { ok: false, code: 'too-long' }
  // v1 uses literal IR keywords only; regex syntax is not interpreted.
  const needle = trimmed.toLowerCase()
  return { ok: true, source: trimmed, test: (text) => text.toLowerCase().includes(needle) }
}

/**
 * Compile a configured list, dropping invalid entries.
 * @param {unknown} list
 * @returns {{ patterns: Array<{source: string, test: Function}>, dropped: string[] }}
 */
export function compilePatterns(list) {
  const patterns = []
  const dropped = []
  const input = Array.isArray(list) ? list : []
  for (const entry of input.slice(0, MAX_PATTERNS)) {
    const compiled = compilePattern(entry)
    if (compiled.ok) patterns.push({ source: compiled.source, test: compiled.test })
    else dropped.push(compiled.code)
  }
  return { patterns, dropped }
}

/**
 * Find the first pattern that matches any of the supplied texts.
 * @param {Array<{source: string, test: Function}>} patterns
 * @param {Array<unknown>} texts candidate strings; non-strings are ignored
 * @returns {{ matched: boolean, index: number, source?: string }}
 */
export function matchesAny(patterns, texts) {
  if (!Array.isArray(patterns) || patterns.length === 0) return { matched: false, index: -1 }
  const haystacks = []
  for (const text of texts) {
    if (typeof text !== 'string' || text === '') continue
    haystacks.push(text.length > MAX_HAYSTACK_CHARS ? text.slice(0, MAX_HAYSTACK_CHARS) : text)
  }
  if (haystacks.length === 0) return { matched: false, index: -1 }
  for (let index = 0; index < patterns.length; index += 1) {
    const pattern = patterns[index]
    if (typeof pattern?.test !== 'function') continue
    for (const text of haystacks) {
      if (pattern.test(text)) return { matched: true, index, source: pattern.source }
    }
  }
  return { matched: false, index: -1 }
}
