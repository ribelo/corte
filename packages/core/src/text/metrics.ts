import * as Effect from "effect/Effect"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

/**
 * The face a font file holds, as renderers pick it: its family name from the `name` table, its
 * weight from `OS/2`, and whether it is italic. A composition names fonts by its own keys; the
 * SVG names faces this way, so a key needn't match the file.
 */
export const Face = Schema.Struct({
  family: Schema.String,
  weight: Schema.Int,
  style: Schema.Literals(["normal", "italic"]),
})
export type Face = typeof Face.Type

/** One font's advance widths and vertical extent, in em. Kerning is not applied. */
export const Metrics = Schema.Struct({
  /** The key the composition declared the font under. */
  family: Schema.String,
  face: Face,
  advances: Schema.Record(Schema.String, Schema.Finite),
  /** Width used for characters the table does not list: the average of the listed ones. */
  fallback: Schema.Finite,
  /** How far the glyphs reach above and below the baseline. */
  ascent: Schema.Finite,
  descent: Schema.Finite,
  /** The characters it has a glyph for, as ranges of code points, first and last, in order. */
  covers: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.Int, Schema.Int]))),
})
export type Metrics = typeof Metrics.Type

/** The metrics of every font a composition declares, published as `Video.Fonts`. */
export const Fonts = Schema.Struct({
  /** The name of the face text that names none is set in; none when there is no face at all. */
  defaultFamily: Schema.optionalKey(Schema.String),
  /** Why there is no face at all: the film declares none, and Google's Inter couldn't be downloaded. */
  unavailable: Schema.optionalKey(Schema.String),
  families: Schema.Record(Schema.String, Metrics),
})
export type Fonts = typeof Fonts.Type

/** Why font bytes can't be measured. */
export const Problem = Schema.Literals(["Malformed", "MissingTables", "NoFamilyName", "NoCharacterMap", "NoCharacters"])
export type Problem = typeof Problem.Type

export const describeProblem = (problem: Problem): string => {
  switch (problem) {
    case "Malformed":
      return "its tables are truncated or malformed"
    case "MissingTables":
      return "it lacks one of the head, hhea, hmtx, cmap or name tables"
    case "NoFamilyName":
      return "it has no family name"
    case "NoCharacterMap":
      return "it has no Unicode character map"
    case "NoCharacters":
      return "it maps none of the characters text is measured with"
  }
}

export class FontMetricsError extends Schema.TaggedError<FontMetricsError>()("FontMetricsError", {
  problem: Problem,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    return `The font can't be measured: ${describeProblem(this.problem)}`
  }
}

/** Printable ASCII, Latin-1 and the punctuation and arrows that titles and code tend to use. */
export const defaultCharacters = [
  ...Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index)),
  ...Array.from({ length: 96 }, (_, index) => String.fromCharCode(0xa0 + index)),
  // Code points, as a font's character map keys them.
  ...Array.from("…–—‘’“”•·→←↑↓✓✗×€™"),
]

/** The original sample used for fallback widths and conservative text bounds. */
export const defaultSample: ReadonlySet<string> = new Set(defaultCharacters)

// Whether `code` is in one of `ranges`, which are in order.
const within = (ranges: ReadonlyArray<readonly [number, number]>, code: number) => {
  let [low, high] = [0, ranges.length - 1]
  while (low <= high) {
    const middle = (low + high) >> 1
    const [start, end] = ranges[middle] ?? [0, -1]
    if (code < start) high = middle - 1
    else if (code > end) low = middle + 1
    else return true
  }
  return false
}

// Variation selectors choose how the character before them is drawn, as text or as an emoji: a font
// draws that character without a glyph of their own.
const selectors = /^[\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]$/u

/**
 * The characters of `text` its font lacks, each once, which draw as an empty box or nothing, since
 * corte never falls back to another font. Spaces, line breaks and invisible format characters,
 * such as a soft hyphen or an emoji's joiner, and variation selectors don't count. Metrics made without the font's
 * character map can only tell for the characters corte measures.
 */
export const missing = (metrics: Metrics, text: string): ReadonlyArray<string> => [
  ...new Set(
    Array.from(text).filter((character) => {
      if (/^[\p{Z}\p{Cc}\p{Cf}]$/u.test(character) || selectors.test(character)) return false
      const { covers } = metrics
      if (covers !== undefined) return !within(covers, character.codePointAt(0) ?? 0)
      return defaultSample.has(character) && metrics.advances[character] === undefined
    }),
  ),
]

/** Width of `text` set at `fontSize`, in pixels, with `letterSpacing` after every character. */
export const measure = (metrics: Metrics, text: string, fontSize: number, letterSpacing = 0): number => {
  let width = 0
  let characters = 0
  for (const character of text) {
    width += metrics.advances[character] ?? metrics.fallback
    characters++
  }
  return width * fontSize + characters * letterSpacing
}

/** The metrics of the font `family` names, or of the default font: none for a key not declared, or no font at all. */
export const metricsOf = (fonts: Fonts, family?: string): Metrics | undefined => {
  const key = family ?? fonts.defaultFamily
  return key === undefined ? undefined : fonts.families[key]
}

/** Width of `text` set at `fontSize` in `family`, or in the default font, in pixels. */
export const width = (fonts: Fonts, text: string, fontSize: number, family?: string, letterSpacing = 0): number => {
  const metrics = metricsOf(fonts, family)
  return metrics === undefined ? 0 : measure(metrics, text, fontSize, letterSpacing)
}

// The tables of the face whose directory is at `directory`: 0 in a font file, elsewhere in a
// collection, whose tables' offsets count from the start of the file all the same.
const tables = (view: DataView, directory = 0) => {
  const found = new Map<string, number>()
  for (let index = 0; index < view.getUint16(directory + 4); index++) {
    const at = directory + 12 + index * 16
    const tag = String.fromCharCode(
      view.getUint8(at),
      view.getUint8(at + 1),
      view.getUint8(at + 2),
      view.getUint8(at + 3),
    )
    found.set(tag, view.getUint32(at + 8))
  }
  return found
}

// cmap format 4 (BMP) and 12 (full Unicode), whichever the font carries.
const glyphLookup = (view: DataView, cmap: number): ((code: number) => number) | undefined => {
  let format4: number | undefined
  let format12: number | undefined
  for (let index = 0; index < view.getUint16(cmap + 2); index++) {
    const platform = view.getUint16(cmap + 4 + index * 8)
    const encoding = view.getUint16(cmap + 6 + index * 8)
    const offset = cmap + view.getUint32(cmap + 8 + index * 8)
    const format = view.getUint16(offset)
    const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10))
    if (unicode && format === 12) format12 = offset
    if (unicode && format === 4) format4 = offset
  }
  if (format12 !== undefined) {
    const table = format12
    const groups = view.getUint32(table + 12)
    return (code) => {
      for (let group = 0; group < groups; group++) {
        const at = table + 16 + group * 12
        const start = view.getUint32(at)
        if (code >= start && code <= view.getUint32(at + 4)) return view.getUint32(at + 8) + code - start
      }
      return 0
    }
  }
  if (format4 === undefined) return undefined
  const table = format4
  const segments = view.getUint16(table + 6) / 2
  const ends = table + 14
  const starts = ends + segments * 2 + 2
  const deltas = starts + segments * 2
  const ranges = deltas + segments * 2
  return (code) => {
    for (let segment = 0; segment < segments; segment++) {
      if (view.getUint16(ends + segment * 2) < code) continue
      const start = view.getUint16(starts + segment * 2)
      if (start > code) return 0
      const delta = view.getInt16(deltas + segment * 2)
      const range = view.getUint16(ranges + segment * 2)
      if (range === 0) return (code + delta) & 0xff_ff
      const glyph = view.getUint16(ranges + segment * 2 + range + (code - start) * 2)
      return glyph === 0 ? 0 : (glyph + delta) & 0xff_ff
    }
    return 0
  }
}

/** The code points a font's character map gives a glyph, as ranges merged in order. */
const coverage = (
  glyphOf: (code: number) => number,
  view: DataView,
  cmap: number,
  onGlyph?: (code: number, glyph: number) => void,
): Array<[number, number]> => {
  // The segments or groups the table maps, then each code in them that maps to a glyph.
  const spans: Array<[number, number]> = []
  for (let index = 0; index < view.getUint16(cmap + 2); index++) {
    const platform = view.getUint16(cmap + 4 + index * 8)
    const encoding = view.getUint16(cmap + 6 + index * 8)
    if (!(platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10)))) continue
    const offset = cmap + view.getUint32(cmap + 8 + index * 8)
    const format = view.getUint16(offset)
    if (format === 12) {
      for (let group = 0; group < view.getUint32(offset + 12); group++) {
        const at = offset + 16 + group * 12
        spans.push([view.getUint32(at), view.getUint32(at + 4)])
      }
    } else if (format === 4) {
      const segments = view.getUint16(offset + 6) / 2
      const ends = offset + 14
      const starts = ends + segments * 2 + 2
      for (let segment = 0; segment < segments; segment++) {
        const start = view.getUint16(starts + segment * 2)
        const end = view.getUint16(ends + segment * 2)
        if (start !== 0xff_ff) spans.push([start, end])
      }
    }
  }
  spans.sort(([a], [b]) => a - b)
  const ranges: Array<[number, number]> = []
  for (const [start, end] of spans) {
    // At most the Basic Multilingual Plane and the planes after it a font can map.
    for (let code = start; code <= Math.min(end, 0x10_ff_ff); code++) {
      const last = ranges.at(-1)
      if (last !== undefined && code <= last[1]) {
        code = last[1]
        continue
      }
      const glyph = glyphOf(code)
      if (glyph === 0) continue
      onGlyph?.(code, glyph)
      if (last !== undefined && last[1] === code - 1) last[1] = code
      else ranges.push([code, code])
    }
  }
  return ranges
}

const utf16 = (view: DataView, at: number, length: number) => {
  let text = ""
  for (let offset = 0; offset + 1 < length; offset += 2) text += String.fromCharCode(view.getUint16(at + offset))
  return text
}

const latin = (view: DataView, at: number, length: number) => {
  let text = ""
  for (let offset = 0; offset < length; offset++) text += String.fromCharCode(view.getUint8(at + offset))
  return text
}

// The family renderers match: the typographic family (name 16) when the font has one, as in
// "Inter" for Inter SemiBold, else the legacy family (name 1). English Windows names come first.
const familyName = (view: DataView, table: number): string | undefined => nameOf(view, table, [16, 1])

// The first of the name records `ids` that a font has, in English or Unicode, trimmed.
const nameOf = (view: DataView, table: number, ids: ReadonlyArray<number>): string | undefined => {
  const count = view.getUint16(table + 2)
  const storage = table + view.getUint16(table + 4)
  const records = Array.from({ length: count }, (_, index) => {
    const at = table + 6 + index * 12
    return {
      platform: view.getUint16(at),
      encoding: view.getUint16(at + 2),
      language: view.getUint16(at + 4),
      id: view.getUint16(at + 6),
      length: view.getUint16(at + 8),
      offset: storage + view.getUint16(at + 10),
    }
  })
  for (const id of ids) {
    const named = records.filter((record) => record.id === id)
    const record =
      named.find(({ platform, language }) => platform === 3 && language === 0x4_09) ??
      named.find(({ platform }) => platform === 3 || platform === 0) ??
      named.find(({ platform, encoding }) => platform === 1 && encoding === 0)
    if (record === undefined) continue
    const name =
      record.platform === 1 ? latin(view, record.offset, record.length) : utf16(view, record.offset, record.length)
    if (name.trim() !== "") return name.trim()
  }
  return undefined
}

/**
 * What a face is called: its family, its full name ("Helvetica Bold") and its PostScript name
 * ("Helvetica-Bold"), as its `name` table has them; in a collection, of the face whose table
 * directory is at `directory`, read in place. Nothing for bytes that aren't a font.
 */
export const namesOf = (
  bytes: Uint8Array,
  directory = 0,
): { readonly family?: string; readonly full?: string; readonly postscript?: string } | undefined => {
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const name = tables(view, directory).get("name")
    if (name === undefined) return undefined
    const family = nameOf(view, name, [16, 1])
    const full = nameOf(view, name, [4])
    const postscript = nameOf(view, name, [6])
    return {
      ...(family === undefined ? {} : { family }),
      ...(full === undefined ? {} : { full }),
      ...(postscript === undefined ? {} : { postscript }),
    }
  } catch {
    return undefined
  }
}

/** A font that reads, but lacks what text is measured with. */
const lacking = (problem: Problem) => Result.fail(new FontMetricsError({ problem }))

/**
 * Reads advance widths from TrueType or OpenType font bytes. When `characters` is omitted, every
 * printable code point the font's character map covers is measured from `hmtx`, so extended Latin
 * (Polish, Czech, Turkish, Vietnamese, …), Cyrillic, Greek, punctuation and other scripts use their
 * real glyph widths instead of falling back to the average width.
 */
export const parse = (bytes: Uint8Array, family: string, characters?: ReadonlyArray<string>) =>
  Effect.try({
    try: (): Result.Result<Metrics, FontMetricsError> => {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      const found = tables(view)
      const head = found.get("head")
      const hhea = found.get("hhea")
      const hmtx = found.get("hmtx")
      const cmap = found.get("cmap")
      const name = found.get("name")
      const os2 = found.get("OS/2")
      if (head === undefined || hhea === undefined || hmtx === undefined || cmap === undefined || name === undefined) {
        return lacking("MissingTables")
      }
      const realFamily = familyName(view, name)
      if (realFamily === undefined) return lacking("NoFamilyName")
      // OS/2 says the weight, and italic (bit 0) or oblique (bit 9); fonts without it use head's macStyle.
      const weight = os2 === undefined ? 400 : view.getUint16(os2 + 4)
      const italic =
        os2 === undefined ? (view.getUint16(head + 44) & 0b10) !== 0 : (view.getUint16(os2 + 62) & 0b10_0000_0001) !== 0
      const unitsPerEm = view.getUint16(head + 18)
      const ascender = view.getInt16(hhea + 4)
      const descender = view.getInt16(hhea + 6)
      const longMetrics = view.getUint16(hhea + 34)
      const glyphOf = glyphLookup(view, cmap)
      if (glyphOf === undefined || unitsPerEm === 0 || longMetrics === 0) {
        return lacking("NoCharacterMap")
      }
      const advances: Record<string, number> = {}
      const advanceOf = (glyph: number) => {
        const advance = view.getUint16(hmtx + 4 * Math.min(glyph, longMetrics - 1))
        return Math.round((advance / unitsPerEm) * 10_000) / 10_000
      }
      const covers = coverage(
        glyphOf,
        view,
        cmap,
        characters === undefined
          ? (code, glyph) => {
              // Skip ASCII and C1 control codes when measuring the whole map.
              if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return
              advances[String.fromCodePoint(code)] = advanceOf(glyph)
            }
          : undefined,
      )
      if (characters !== undefined) {
        for (const character of characters) {
          const glyph = glyphOf(character.codePointAt(0) ?? 0)
          if (glyph !== 0) advances[character] = advanceOf(glyph)
        }
      }
      // Keep the fallback width anchored to the default Latin sample when present, falling back to
      // all measured glyphs for single-script non-Latin fonts.
      const sampleWidths: Array<number> = []
      if (characters === undefined) {
        for (const character of defaultSample) {
          const value = advances[character]
          if (value !== undefined) sampleWidths.push(value)
        }
      }
      const fallbackPool = sampleWidths.length > 0 ? sampleWidths : Object.values(advances)
      if (fallbackPool.length === 0) return lacking("NoCharacters")
      const fallback =
        Math.round((fallbackPool.reduce((total, width) => total + width, 0) / fallbackPool.length) * 10_000) / 10_000
      const em = (units: number) => Math.round((units / unitsPerEm) * 10_000) / 10_000
      const face: Face = {
        family: realFamily,
        weight: weight === 0 ? 400 : weight,
        style: italic ? "italic" : "normal",
      }
      return Result.succeed({ family, face, advances, fallback, ascent: em(ascender), descent: em(-descender), covers })
    },
    catch: (cause) => new FontMetricsError({ problem: "Malformed", cause }),
  }).pipe(Effect.flatMap(Effect.fromResult))
