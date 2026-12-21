import * as Cause from "effect/Cause"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import * as SchemaTransformation from "effect/SchemaTransformation"
import * as Composition from "@corte/core/Composition"
import * as CompositionInternal from "@corte/core/internal/composition"
import * as Moment from "@corte/core/Moment"
import * as FilmSound from "@corte/core/internal/film-sound"
import * as Nests from "@corte/core/internal/nests"
import type * as Film from "@corte/core/Film"
import * as Clips from "@corte/core/internal/footage-clip"
import type * as Scene from "@corte/core/Scene"
import * as Scenes from "@corte/core/internal/scenes"
import * as Layout from "@corte/core/internal/layout"
import * as Svg from "@corte/core/internal/svg"
import * as Findings from "./findings.ts"
import { problemOf } from "../terminal/report.ts"

// What `corte check` finds without drawing a pixel: it builds every frame's Scene IR, as a render
// would, and names what a frame draws that the composition never declared, and the frames that
// don't build or can't be written. A render would stop at the first of them, at its frame; this lists them all at once. It also lays each frame out as the renderer
// does, and names what can't be laid out, what lays out but likely isn't meant, such as a node past
// its group's box, and text cut by the frame's edge.

/** What a frame draws with, by the name the composition declares it under. */
export interface Reference {
  readonly kind: "font" | "image" | "video" | "source" | "filter"
  readonly key: string
}

/** A name a frame draws with that the composition doesn't declare, and the frames that do. */
export interface Undeclared extends Reference {
  readonly firstFrame: number
  readonly lastFrame: number
  readonly frames: number
  /** What to change. */
  readonly message: string
}

/** Frames that fail to build, alike: the first, how many, and what they fail with. */
export interface Broken {
  readonly firstFrame: number
  readonly frames: number
  readonly code: string
  readonly message: string
}

/** A box in the frame's pixels. */
export interface Box {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/**
 * Something wrong with the picture a frame draws, found in the renderer's own layout:
 *
 * - `layout_error` (error): a node that can't be laid out, as a fill in a group that has no size;
 *   a render stops at it.
 * - `layout_overflow` (warning): a node whose laid box runs past its group's, when the group has a
 *   size of its own, or past the frame, before its `translate` and `transform`.
 * - `text_cut` (warning): text its `maxLines` cut, ending in "…", with the words it lost.
 * - `layout_ignored` (warning): a value its group has no use for, such as `grow` outside a row or a
 *   column, or an `align` axis a row or a column places by its `justify`.
 * - `aspect_lost` (warning): an `aspect` its room or its sizes overrule.
 * - `text_overflow` (error): text that doesn't fit its box even at its smallest size: a word wider
 *   than it, or lines taller.
 * - `text_off_frame` (warning): text whose lines hold still partly past the frame's edge; the
 *   padding of a box around them doesn't count. Text that moves across it, as an entrance does,
 *   and text wholly off the frame aren't reported.
 * - `text_off_safe_area` (warning, with `--safe-area`): the same, past the safe area's edge.
 * - `text_off_texture` (warning): the same, past the edge of the `h.texture` it's drawn in, which
 *   cuts it before a source draws the texture on the frame.
 * - `text_missing_glyphs` (warning): text with characters its font has no glyph for, which draw as
 *   an empty box or nothing.
 * - `svg_font_missing` (warning): an SVG image whose text asks for a font family that is neither
 *   the name of one of the composition's fonts nor a face of one, so it's drawn in the default font
 *   instead.
 */
export interface Finding {
  readonly code:
    | "layout_error"
    | "layout_overflow"
    | "text_cut"
    | "layout_ignored"
    | "aspect_lost"
    | "text_overflow"
    | "text_off_frame"
    | "text_off_safe_area"
    | "text_off_texture"
    | "text_missing_glyphs"
    | "svg_font_missing"
    | "text_without_font"
  readonly severity: "error" | "warning"
  /** Where it is in the frame's tree, as `corte inspect --json` prints it. */
  readonly node: string
  readonly text?: string
  /** For `text_missing_glyphs`, the characters its font lacks; for `svg_font_missing`, the families. */
  readonly missing?: ReadonlyArray<string>
  /** For `svg_font_missing`, the image asset whose text asks for them. */
  readonly asset?: string
  /** The shot it's in, by the name `--scene` takes; none while a transition blends two. */
  readonly shot?: string
  readonly firstFrame: number
  readonly lastFrame: number
  readonly frames: number
  /** What it covers on its first frame, in the frame's pixels, or in a texture's for what one draws. */
  readonly box: Box
  /** Where it should be: the frame, the safe area, or the texture. */
  readonly within?: Box
  /** What's wrong, and what to change. */
  readonly message: string
}

/**
 * A clip `Footage.play` placed whose picture and sound came apart, a warning:
 *
 * - `footage_unseen`: its sound is heard, as the mix plays it, the fades of its role and of the master included, and no
 *   frame draws its video while it plays, as when the shot's view never draws the clip with
 *   `h.video.clip`; or a nest is heard and no frame draws the clip `Footage.play` placed it with.
 * - `footage_silent`: past where its sound ended, a frame draws its picture moving on as it was
 *   placed, and no clip of the video plays then, as when a shot holds to `clip.end` after
 *   `clip.stop`. It moves: the frame next to it is drawn as placed too, so a still of the video
 *   that falls on the same time once isn't reported, nor a picture held on its last frame, as
 *   past a clip's end.
 *
 * A clip is a sound the timing marks as `footage`, as `Footage.play` places it; a sound file or a
 * synth played with a video's name isn't one. It's drawn when any frame of its video is drawn while
 * it plays. A nest's clips are watched in the nest's own time and frames, as `--nest` checks it,
 * however the film places it; a time past a video's last frame holds that frame, and doesn't move.
 */
export interface FootageFinding {
  readonly code: "footage_unseen" | "footage_silent"
  readonly severity: "warning"
  /** The video, by its name, or the nest, for a nest heard and never drawn. */
  readonly video: string
  /** The nest that plays it, by the name `--nest` takes; none for the film's own. */
  readonly nest?: string
  /** Where its sound plays in the film, or in its nest's time, in seconds. */
  readonly start: number
  readonly end: number
  /** The shot it's in, by the name `--scene` takes, or its nest's shot. */
  readonly shot?: string
  /** In the film's frames, or in its nest's; for `footage_unseen`, the frames its sound is heard on; for `footage_silent`, those its picture plays on silent. */
  readonly firstFrame: number
  readonly lastFrame: number
  readonly frames: number
  /** What's wrong, and what to change. */
  readonly message: string
}

/** What `corte check` found. */
export interface Report {
  /** How many frames it checked: all of them. */
  readonly frames: number
  readonly undeclared: ReadonlyArray<Undeclared>
  readonly broken: ReadonlyArray<Broken>
  readonly picture: ReadonlyArray<Finding>
  readonly footage: ReadonlyArray<FootageFinding>
}

/** The share of the frame's height or width kept clear at each edge, as a platform's interface needs. */
export interface Margins {
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly left: number
}

const Share = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 0.45 }))

/**
 * `--safe-area` as it's typed: one share for every edge, `0.05`, or four, in CSS's order, top,
 * right, bottom and left: `0.15,0.18,0.35,0.11` is what TikTok, Reels and Shorts all leave clear
 * at 9:16.
 */
export const SafeAreaText = Schema.String.check(
  Schema.makeFilter((text) => {
    const shares = text.split(",").map((part) => Number(part.trim()))
    if (shares.length !== 1 && shares.length !== 4) {
      return `Expected one share for every edge (0.05) or four, top,right,bottom,left (0.15,0.18,0.35,0.11), not "${text}"`
    }
    return shares.every((share) => Number.isFinite(share) && share >= 0 && share <= 0.45)
      ? true
      : `Each share of "${text}" is a number from 0 to 0.45, a share of the frame's height or width`
  }),
).pipe(
  Schema.decodeTo(
    Schema.Struct({ top: Share, right: Share, bottom: Share, left: Share }),
    SchemaTransformation.transform({
      decode: (text: string): Margins => {
        const [top = 0, right = top, bottom = top, left = right] = text.split(",").map((part) => Number(part.trim()))
        return { top, right, bottom, left }
      },
      encode: ({ top, right, bottom, left }: Margins) =>
        top === right && right === bottom && bottom === left ? `${top}` : `${top},${right},${bottom},${left}`,
    }),
  ),
)

/** How `corte check` looks at the picture. */
export interface Options {
  /**
   * What's kept clear at the edges, as a platform's interface needs: one share of the frame's width
   * and height for every edge, or a share for each.
   */
  readonly safeArea?: number | Margins
  /** Told how many frames are checked, as each is. */
  readonly checked?: (frames: number) => Effect.Effect<void>
}

/** Options for checking a contiguous slice `[from, to)` of a film's frames. */
export interface RangeOptions extends Options {
  /** First frame in the slice, inclusive (default `0`). */
  readonly from?: number
  /** End frame of the slice, exclusive (default `prepared.video.durationInFrames`). */
  readonly to?: number
}

/** Set by `corte check --processes` on each worker child, naming its frame range and output file. */
export const partVariable = "CORTE_CHECK_PART"

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** Worker configuration passed from `corte check` to each child process via `CORTE_CHECK_PART`. */
export const PartConfig = Schema.fromJsonString(
  Schema.Struct({ from: NonNegativeInt, to: NonNegativeInt, output: Schema.String }),
)
export type PartConfig = typeof PartConfig.Type

// What starts a worker's progress line on stderr: a record separator no normal message holds.
const progressMarker = "\u001ecorte-check "

/** A worker's stderr line telling its parent how many frames of its slice it has checked. */
export const progressLine = (done: number) => `${progressMarker}${done}`

/** Reads a worker's progress line, or `undefined` for any other line. */
export const readProgress = (line: string): number | undefined => {
  if (!line.startsWith(progressMarker)) return undefined
  const value = Number(line.slice(progressMarker.length))
  return Number.isInteger(value) && value >= 0 ? value : undefined
}

/**
 * How many processes `corte check` uses by default for a film of `frames` frames on `cores` cores:
 * one process for short films or small machines (avoiding subprocess startup overhead), and up to
 * `Findings.processesFor(cores)` for longer films.
 */
export const defaultProcesses = (frames: number, cores: number): number =>
  frames < 600 || cores < 4 ? 1 : Math.min(Findings.processesFor(cores), Math.max(1, Math.floor(frames / 200)))

const BoxSchema = Schema.Struct({
  left: Schema.Finite,
  top: Schema.Finite,
  right: Schema.Finite,
  bottom: Schema.Finite,
})

const UndeclaredSchema = Schema.Struct({
  kind: Schema.Literals(["font", "image", "video", "source", "filter"]),
  key: Schema.String,
  firstFrame: NonNegativeInt,
  lastFrame: NonNegativeInt,
  frames: NonNegativeInt,
  message: Schema.String,
})

const BrokenSchema = Schema.Struct({
  firstFrame: NonNegativeInt,
  frames: NonNegativeInt,
  code: Schema.String,
  message: Schema.String,
})

const FindingSchema = Schema.Struct({
  code: Schema.Literals([
    "layout_error",
    "layout_overflow",
    "text_cut",
    "layout_ignored",
    "aspect_lost",
    "text_overflow",
    "text_off_frame",
    "text_off_safe_area",
    "text_off_texture",
    "text_missing_glyphs",
    "svg_font_missing",
    "text_without_font",
  ]),
  severity: Schema.Literals(["error", "warning"]),
  node: Schema.String,
  text: Schema.optionalKey(Schema.String),
  missing: Schema.optionalKey(Schema.Array(Schema.String)),
  asset: Schema.optionalKey(Schema.String),
  shot: Schema.optionalKey(Schema.String),
  firstFrame: NonNegativeInt,
  lastFrame: NonNegativeInt,
  frames: NonNegativeInt,
  box: BoxSchema,
  within: Schema.optionalKey(BoxSchema),
  message: Schema.String,
})

const FootagePartSchema = Schema.Struct({
  clips: Schema.Array(
    Schema.Struct({
      on: Schema.Array(NonNegativeInt),
      drawn: NonNegativeInt,
      placedOn: Schema.Array(NonNegativeInt),
      past: Schema.Array(NonNegativeInt),
    }),
  ),
  nests: Schema.Array(
    Schema.Struct({ placement: Schema.String, on: Schema.Array(NonNegativeInt), drawn: NonNegativeInt }),
  ),
})
type FootagePart = typeof FootagePartSchema.Type

const PartSchema = Schema.Struct({
  from: NonNegativeInt,
  to: NonNegativeInt,
  undeclared: Schema.Array(Schema.Struct({ id: Schema.String, entry: UndeclaredSchema })),
  broken: Schema.Array(Schema.Struct({ id: Schema.String, entry: BrokenSchema })),
  picture: Schema.Array(
    Schema.Struct({
      firstId: Schema.String,
      lastId: Schema.String,
      sinceBeforeStart: Schema.Boolean,
      finding: FindingSchema,
    }),
  ),
  footage: FootagePartSchema,
})

/** What one worker checked for its frame slice `[from, to)`, merged by `merge`. */
export type Part = typeof PartSchema.Type

/** JSON encoding of a worker's `Part`. */
export const PartJson = Schema.fromJsonString(PartSchema)

// How far, and past which edges, a box runs out of another.
const past = (box: Box, within: Box) =>
  (
    [
      ["left", within.left - box.left],
      ["top", within.top - box.top],
      ["right", box.right - within.right],
      ["bottom", box.bottom - within.bottom],
    ] as const
  )
    .flatMap(([edge, by]) => (by > 0.5 ? [`${edge} by ${Math.round(by)} px`] : []))
    .join(", ")

// What brings text back in: wrapping narrows a line, but makes the text taller.
const remedy = (off: string) =>
  /left|right/.test(off) && !/top|bottom/.test(off)
    ? "move it in, or wrap it with maxWidth"
    : "move it in, or make it smaller"

// Whether text's lines hold still from one frame to the next: the same top and bottom, and the same
// left, right or middle, whichever its anchor holds while what it says changes, as a counter's does.
// Text that moves, or scales, moves them all. The same but for the rounding of the numbers that place
// it: text that moves a fraction of a pixel a frame is still moving.
const holds = (before: Box, now: Box) => {
  const same = (one: number, other: number) => Math.abs(one - other) < 1e-3
  return (
    same(before.top, now.top) &&
    same(before.bottom, now.bottom) &&
    (same(before.left, now.left) ||
      same(before.right, now.right) ||
      same(before.left + before.right, now.left + now.right))
  )
}

/** A finding of one frame, and whether the text it's about was found so on the frame before as well. */
type Found = Omit<Finding, "firstFrame" | "lastFrame" | "frames" | "shot"> & { readonly sinceBefore?: boolean }

/** Where text's lines are: what shows of them, inside the clips around them, and whole. */
interface Placed {
  readonly lines: Box
  readonly whole: Box
}

/** Where the lines of text were on the frame before: by the place in the tree, and by what they say. */
interface Before {
  readonly at: Map<string, Placed>
  readonly saying: Map<string, ReadonlyArray<Placed>>
}

/** What's wrong with one frame's picture, before it's gathered over frames. */
const pictureOf = (
  laid: ReadonlyArray<Svg.Laid>,
  layout: Layout.Laid,
  before: Before,
  frame: Box,
  safe: Box | undefined,
  svg: (asset: Scene.AssetId) => { readonly missingFonts: ReadonlyArray<string>; readonly drawnIn: string } | undefined,
): ReadonlyArray<Found> => [...layoutOf(laid, layout), ...drawingOf(laid, before, frame, safe, svg)]

const layoutCodes = {
  overflow: "layout_overflow",
  cut: "text_cut",
  ignored: "layout_ignored",
  aspectLost: "aspect_lost",
} as const

/**
 * What layout found, where it put each node it names. A child that runs past its group is reported
 * by what of it shows there: nothing when a clip, a mask or a fade hides what runs past.
 */
const layoutOf = (laid: ReadonlyArray<Svg.Laid>, { errors, findings }: Layout.Laid): ReadonlyArray<Found> => {
  if (errors.length === 0 && findings.length === 0) return []
  const byNode = new Map(laid.map((entry) => [entry.node, entry]))
  const nowhere = { left: 0, top: 0, right: 0, bottom: 0 }
  const at = (node: string): Box => {
    const entry = byNode.get(node)
    return entry?.place ?? entry?.box ?? nowhere
  }
  return [
    ...errors.map((error): Found => ({
      code: "layout_error",
      severity: "error",
      node: error.node,
      box: at(error.node),
      message: error.message,
    })),
    ...findings.flatMap((finding): ReadonlyArray<Found> => {
      const found = {
        code: layoutCodes[finding.kind],
        severity: "warning",
        node: finding.node,
        message: `${finding.at}: ${finding.detail}`,
      } as const
      const entry = byNode.get(finding.node)
      // What runs past its box and shows nothing, scaled to nothing or faded out, isn't seen to.
      if (finding.kind === "overflow" && entry?.box === undefined) return []
      if (finding.group !== undefined) {
        return entry?.box === undefined || entry.overflows === undefined
          ? []
          : [{ ...found, box: entry.box, within: entry.overflows }]
      }
      const text = entry?.text
      // Text whose lines run past its box, even at its smallest size: drawn where its lines reach.
      if (finding.kind === "overflow" && finding.group === undefined && text !== undefined) {
        return [
          { ...found, code: "text_overflow", severity: "error", text: text.text, box: text.whole ?? at(finding.node) },
        ]
      }
      return [{ ...found, box: at(finding.node) }]
    }),
  ]
}

/** What's wrong with what a frame draws, node by node. */
const drawingOf = (
  laid: ReadonlyArray<Svg.Laid>,
  before: Before,
  frame: Box,
  safe: Box | undefined,
  svg: (asset: Scene.AssetId) => { readonly missingFonts: ReadonlyArray<string>; readonly drawnIn: string } | undefined,
) =>
  laid.flatMap(({ node, text, box, texture, asset }): ReadonlyArray<Found> => {
    // Text with no font measures nothing, so a clip around it leaves it no box: it's reported where
    // it would be, and fails the render all the same.
    if (text?.fontless === true) {
      const quoted = JSON.stringify(text.text.length > 40 ? `${text.text.slice(0, 39)}…` : text.text)
      return [
        {
          code: "text_without_font",
          severity: "error",
          node,
          text: text.text,
          box: box ?? text.whole ?? { left: 0, top: 0, right: 0, bottom: 0 },
          message: `Text ${quoted} at ${node} has no font: assets.fonts declares none, and Google's Inter, which it would be set in, didn't download. Connect once to download Inter, or declare a font`,
        },
      ]
    }
    if (box === undefined) return []
    const drawing = asset === undefined ? undefined : svg(asset)
    if (asset !== undefined && drawing !== undefined && drawing.missingFonts.length > 0) {
      const named = drawing.missingFonts.map((family) => `"${family}"`).join(", ")
      return [
        {
          code: "svg_font_missing",
          severity: "warning",
          node,
          box,
          missing: drawing.missingFonts,
          asset,
          message: `Image "${asset}" at ${node} sets text in ${named}, which none of assets.fonts is, so it's drawn in "${drawing.drawnIn}" instead: declare a font by that name in assets.fonts, its own file (Assets.font(${JSON.stringify(drawing.missingFonts[0])}, file)) or a Google face with its metrics ({ name: ${JSON.stringify(drawing.missingFonts[0])} }), or export the SVG's text as paths`,
        },
      ]
    }
    if (text === undefined) return []
    const quoted = JSON.stringify(text.text.length > 40 ? `${text.text.slice(0, 39)}…` : text.text)
    const found: Array<Found> = []
    if (!text.fits) {
      found.push({
        code: "text_overflow",
        severity: "error",
        node,
        text: text.text,
        box,
        message: `Text ${quoted} at ${node} has a word wider than its box even at ${text.fontSize.toFixed(1)} px: shorten it, give it more room, or a smaller minFontSize`,
      })
    }
    if (text.missing !== undefined) {
      const characters = text.missing.map((character) => JSON.stringify(character)).join(", ")
      found.push({
        code: "text_missing_glyphs",
        severity: "warning",
        node,
        text: text.text,
        missing: text.missing,
        box,
        message: `Text ${quoted} at ${node} has ${characters}, which its font lacks: they draw as an empty box or nothing. Use other characters, or a font that has them`,
      })
    }
    // The edges are about its lines, not the padding of a box around them. Only text that holds
    // still: one moving across the edge is on its way in or out. Whether it moves is told from its
    // lines whole: a clip can hold one edge of what shows still while the text moves.
    const { lines, whole } = text
    // Where it was the frame before: at the same place in the tree, as a counter that ticks is,
    // or saying the same in the same place, wherever the tree, which moves as what's around it comes
    // and goes, puts it now.
    if (lines === undefined || whole === undefined) return found
    const still = (placed: Placed) => holds(placed.whole, whole)
    const at = before.at.get(node)
    const previous = (at !== undefined && still(at) ? at : (before.saying.get(text.text) ?? []).find(still))?.lines
    if (previous === undefined) return found
    const shown = (box: Box, within: Box) =>
      box.right > within.left && box.left < within.right && box.bottom > within.top && box.top < within.bottom
    if (texture !== undefined) {
      // A texture cuts what it draws at its edges, wherever a source puts it on the frame.
      const edges = { left: 0, top: 0, right: texture.width, bottom: texture.height }
      const off = past(lines, edges)
      if (off === "") return found
      const sinceBefore = past(previous, edges) !== ""
      // Wholly outside, it was most likely laid out for another size: the frame's.
      const shows = lines.right > 0 && lines.left < texture.width && lines.bottom > 0 && lines.top < texture.height
      const where = `in texture "${texture.name}" (${texture.width}×${texture.height}) of the pixels at ${texture.node}`
      found.push({
        code: "text_off_texture",
        severity: "warning",
        node,
        text: text.text,
        box: lines,
        within: edges,
        sinceBefore,
        message: shows
          ? `Text ${quoted} at ${node}, ${where}, runs past its ${off}: move it in, make it smaller, or the texture bigger`
          : `Text ${quoted} at ${node}, ${where}, lies wholly outside it, so it doesn't show: a texture's contents are laid out in its own ${texture.width}×${texture.height} pixels, from its top-left corner, as Video.Size inside it says`,
      })
      return found
    }
    const onFrame = past(lines, frame)
    const onScreen = shown(lines, frame)
    if (onFrame !== "" && onScreen) {
      found.push({
        code: "text_off_frame",
        severity: "warning",
        node,
        text: text.text,
        box: lines,
        within: frame,
        sinceBefore: past(previous, frame) !== "" && shown(previous, frame),
        message: `Text ${quoted} at ${node} runs past the frame's ${onFrame}: ${remedy(onFrame)}`,
      })
    } else if (safe !== undefined && onScreen) {
      const offSafe = past(lines, safe)
      if (offSafe !== "") {
        found.push({
          code: "text_off_safe_area",
          severity: "warning",
          node,
          text: text.text,
          box: lines,
          within: safe,
          sinceBefore: past(previous, safe) !== "" && shown(previous, frame),
          message: `Text ${quoted} at ${node} runs past the safe area's ${offSafe}: ${remedy(offSafe)}`,
        })
      }
    }
    return found
  })

/**
 * Every font, image, video, source and filter a node draws with, inputs to sources and masks
 * included.
 */
export const references = (node: Scene.Node): ReadonlyArray<Reference> => {
  switch (node._tag) {
    case "Group":
      return [
        ...(node.layer?.filters ?? []).map(({ filter }) => ({ kind: "filter" as const, key: filter })),
        ...[...(node.mask ?? []), ...node.children].flatMap(references),
      ]
    case "Text":
    case "TextPath": {
      const families = [node.family, ...(node._tag === "Text" ? (node.runs ?? []).map((run) => run.family) : [])]
      return families.flatMap((key) => (key === undefined ? [] : [{ kind: "font" as const, key }]))
    }
    case "Image":
      return [{ kind: "image", key: node.asset }]
    case "Video":
      return [{ kind: "video", key: node.asset }]
    case "Pixels":
      return [
        { kind: "source", key: node.source },
        ...(node.inputs ?? []).flatMap((input) => input.children.flatMap(references)),
      ]
    default:
      return []
  }
}

/** A clip `corte check` watches: where it's placed, and what the frames showed of it. */
interface Watched {
  readonly video: string
  /** Where its sound plays, in seconds: to where it ended, stopped or not. */
  readonly start: number
  readonly end: number
  /** Its mapping, carried on past its end, as a picture drawn from where it was placed shows it. */
  readonly placed: Clips.Clip
  /** Whether its video has sound. */
  readonly sounds: boolean
  /** How loud it plays at a moment, in flicks, as the mix plays it: its gain, and the fades of its role and of the master. */
  readonly loudness: (flicks: number) => number
  /** The frames its sound is heard on. */
  readonly on: Array<number>
  /** How many of them draw its video. */
  drawn: number
  /** The frames that draw its video at the time its mapping, carried on, gives. */
  readonly placedOn: Set<number>
  /** Those of them past its end, with no clip of the video on them. */
  readonly past: Array<number>
}

/** The videos a frame draws, by name, and the time into each it shows. */
const videosIn = (node: Scene.Node): ReadonlyArray<{ readonly asset: string; readonly time: number }> => {
  switch (node._tag) {
    case "Group":
      return [...(node.mask ?? []), ...node.children].flatMap(videosIn)
    case "Video":
      return [{ asset: node.asset, time: node.time }]
    case "Pixels":
      return (node.inputs ?? []).flatMap((input) => input.children.flatMap(videosIn))
    default:
      return []
  }
}

/** The frames a composition's scenes name, as `--scene` takes them, but none while a transition blends two. */
const shotsOf =
  (prepared: Composition.Prepared<unknown>) =>
  (frame: number): string | undefined => {
    const within = (span: { readonly startFrame: number; readonly durationInFrames: number }) =>
      frame >= span.startFrame && frame < span.startFrame + span.durationInFrames
    return prepared.scenes.some(({ transition }) => transition !== undefined && within(transition))
      ? undefined
      : prepared.scenes.find(within)?.name
  }

/**
 * Watches the clips `Footage.play` placed in a cut, the film's or a nest's, in its own time: each by
 * its video's sound, which the timing marks as footage. Each frame, what's heard and drawn of each
 * clip, and its picture drawn as it was placed past where its sound ended, with no clip of the video
 * playing then; at the end, what came apart.
 */
const watchFootage = (prepared: Composition.Prepared<unknown>, nest: string | undefined) => {
  const { assets } = prepared
  const fps = prepared.video.fps
  const shotAt = shotsOf(prepared)
  const decoded = new Map<string, { readonly frames: number; readonly heard: boolean }>(
    [...assets.videos.values()].map(({ id, frames, sound }) => [id, { frames, heard: sound !== undefined }]),
  )
  const timing = prepared.layout?.timing
  const seen = (timing?.sounds ?? []).flatMap((placed): ReadonlyArray<Watched> =>
    placed.footage === true && timing !== undefined
      ? [
          {
            video: placed.sound,
            start: Moment.toSeconds(placed.start),
            end: Moment.toSeconds(placed.end),
            placed: {
              video: placed.sound,
              start: placed.start,
              end: Moment.add(placed.start, Duration.days(1)),
              from: placed.from,
              rate: placed.rate ?? 1,
            },
            sounds: decoded.get(placed.sound)?.heard === true,
            loudness: FilmSound.gainOf(timing, placed),
            on: [],
            drawn: 0,
            placedOn: new Set(),
            past: [],
          },
        ]
      : [],
  )
  const playsOn = (clip: { readonly start: number; readonly end: number }, frame: number) =>
    clip.start < (frame + 1) / fps - 1e-9 && clip.end > frame / fps + 1e-9
  // The nests this cut plays, each placement by the sounds and lines heard through it, its nests'
  // included: heard on a frame one of them plays on and the cut turns its role up on, and drawn on a
  // frame whose picture, before nests are drawn into it, names the nest.
  const nests = new Map<
    string,
    { readonly name: string; start: number; end: number; readonly on: Set<number>; drawn: number }
  >()
  const layout = prepared.layout
  // Each sound and line of a cut, as loud as the cut plays it at a moment of its own time: its gain,
  // its voice's, its group's, its role's and the cut's master's.
  const heardIn = (cut: Film.Timing) =>
    [...cut.sounds, ...cut.lines.map((line) => ({ ...line, role: "dialogue" as const }))].flatMap((placed) =>
      FilmSound.unheard(placed)
        ? []
        : [
            {
              start: placed.start,
              end: placed.ringsTo ?? placed.end,
              role: placed.role,
              own: FilmSound.gainOf(cut, placed),
            },
          ],
    )
  const heardThrough =
    timing === undefined || layout === undefined
      ? []
      : timing.nests.flatMap((placed, index) => {
          const inner = layout.nests.get(placed.nest)
          if (inner === undefined || FilmSound.unheard(placed)) return []
          return Nests.heardIn(inner.timing, layout.nests, heardIn, (within) => !FilmSound.unheard(within)).flatMap(
            ({ start, end, role, own, through = [] }) => {
              const at = Nests.playedThrough(placed, start, end, timing.end)
              if (at === undefined) return []
              // Through each placement down to the sound, outermost first: each as loud as the cut
              // that places it plays it, then the sound as its own cut plays it.
              const chain = [{ placed, cut: timing }, ...through].map((step) => ({
                ...step,
                gain: FilmSound.gainOf(step.cut, { start: step.placed.start, gain: step.placed.gain, role }),
              }))
              const loudness = (flicks: number) => {
                let moment = Moment.fromFlicksUnsafe(Math.round(flicks))
                let gain = 1
                for (const step of chain) {
                  gain *= step.gain(moment.flicks)
                  moment = Nests.toNest(step.placed, moment)
                }
                return gain * own(moment.flicks)
              }
              return [
                {
                  nest: placed.nest,
                  placement: String(index),
                  start: Moment.toSeconds(at.start),
                  end: Moment.toSeconds(at.end),
                  loudness,
                },
              ]
            },
          )
        })
  for (const { nest: name, placement, start, end } of heardThrough) {
    const known = nests.get(placement)
    if (known === undefined) nests.set(placement, { name, start, end, on: new Set(), drawn: 0 })
    else {
      known.start = Math.min(known.start, start)
      known.end = Math.max(known.end, end)
    }
  }
  // Where the video has more to show: before its last frame, which a time past it holds, as the
  // decoder does.
  const moves = (video: string, time: number) =>
    Math.floor(time * fps + 1e-6) < (decoded.get(video)?.frames ?? Number.POSITIVE_INFINITY) - 1
  const frame = (frame: number, root: Scene.Node, unnested: Scene.Node | undefined) => {
    if (unnested !== undefined) {
      const named = new Set(videosIn(unnested).map(({ asset }) => asset))
      for (const through of heardThrough) {
        const nest = nests.get(through.placement)
        if (nest === undefined || !playsOn(through, frame) || nest.on.has(frame)) continue
        if (through.loudness(Math.max(through.start, frame / fps) * Moment.flicksPerSecond) <= 0) continue
        nest.on.add(frame)
        if (named.has(through.nest)) nest.drawn++
      }
    }
    const drawnNow = videosIn(root)
    const now = { at: Moment.fromFrameUnsafe(frame, fps), fps }
    for (const clip of seen) {
      const times = drawnNow.flatMap(({ asset, time }) => (asset === clip.video ? [time] : []))
      if (times.length === 0) {
        if (playsOn(clip, frame)) clip.on.push(frame)
        continue
      }
      const placed = Clips.timeAt(clip.placed, now)
      const asPlaced = moves(clip.video, placed) && times.some((time) => Math.abs(time - placed) < 1e-6)
      if (asPlaced) clip.placedOn.add(frame)
      if (playsOn(clip, frame)) {
        clip.on.push(frame)
        clip.drawn++
      } else if (
        asPlaced &&
        frame / fps + 1e-9 >= clip.end &&
        !seen.some((other) => other.video === clip.video && playsOn(other, frame))
      ) {
        clip.past.push(frame)
      }
    }
  }
  const nestFindings = (): ReadonlyArray<FootageFinding> =>
    [...nests.values()].flatMap(({ name, start, end, on, drawn }) => {
      const frames = [...on].sort((a, b) => a - b)
      const [first, last] = [frames[0], frames.at(-1)]
      if (drawn > 0 || first === undefined || last === undefined) return []
      const shot = shotAt(first)
      return [
        {
          code: "footage_unseen" as const,
          severity: "warning" as const,
          video: name,
          ...(nest === undefined ? {} : { nest }),
          start,
          end,
          ...(shot === undefined ? {} : { shot }),
          firstFrame: first,
          lastFrame: last,
          frames: frames.length,
          message: `The nest "${name}" is heard from ${start.toFixed(3)} s to ${end.toFixed(3)} s${nest === undefined ? "" : ` of the nest "${nest}"`}, and no frame draws it: return the clip Footage.play(${name}) gave from the shot and draw it with h.video.clip(clip, h.reads.time)`,
        },
      ]
    })
  const clipFindings = (): ReadonlyArray<FootageFinding> =>
    seen.flatMap(({ video, start, end, sounds, loudness, on, drawn, placedOn, past }) => {
      // Heard: on a frame it plays on, as loud as the mix plays it there, the fades of its role and of the master included.
      const heard = sounds && on.some((frame) => loudness(Math.max(start, frame / fps) * Moment.flicksPerSecond) > 0)
      // Moving: a frame drawn as placed next to another, as a still drawn once at the same time isn't.
      const silent = past.filter((frame) => placedOn.has(frame - 1) || placedOn.has(frame + 1))
      const at = `"${video}" plays from ${start.toFixed(3)} s to ${end.toFixed(3)} s${nest === undefined ? "" : ` of the nest "${nest}"`}`
      const inNest = nest === undefined ? {} : { nest }
      const found: Array<FootageFinding> = []
      const [first, last] = [on[0], on.at(-1)]
      if (heard && drawn === 0 && first !== undefined && last !== undefined) {
        const shot = shotAt(first)
        found.push({
          code: "footage_unseen",
          severity: "warning",
          video,
          ...inNest,
          start,
          end,
          ...(shot === undefined ? {} : { shot }),
          firstFrame: first,
          lastFrame: last,
          frames: on.length,
          message: `${at}, heard, and no frame draws it: return the clip Footage.play gave from ${nest === undefined ? "the shot" : "the nest's shot"} and draw it with h.video.clip(clip, h.reads.time); for its sound alone, declare the file with Assets.sound and play it with Sound.play`,
        })
      }
      const [from, to] = [silent[0], silent.at(-1)]
      if (from !== undefined && to !== undefined) {
        const shot = shotAt(from)
        found.push({
          code: "footage_silent",
          severity: "warning",
          video,
          ...inNest,
          start,
          end,
          ...(shot === undefined ? {} : { shot }),
          firstFrame: from,
          lastFrame: to,
          frames: silent.length,
          message: `${at}, where its sound ends, and its picture plays on past it as it was placed, without its sound, as when it's stopped: end the shot where it ends, with yield* clip.ended, or play the rest as another clip, with gain: 0 for no sound`,
        })
      }
      return found
    })
  const snapshot = (): FootagePart => ({
    clips: seen.map(({ on, drawn, placedOn, past }) => ({ on, drawn, placedOn: [...placedOn], past })),
    nests: [...nests.entries()].map(([placement, { on, drawn }]) => ({ placement, on: [...on], drawn })),
  })
  const absorb = (part: FootagePart) => {
    part.clips.forEach((chunk, index) => {
      const clip = seen[index]
      if (clip === undefined) return
      for (const each of chunk.on) clip.on.push(each)
      clip.drawn += chunk.drawn
      for (const each of chunk.placedOn) clip.placedOn.add(each)
      for (const each of chunk.past) clip.past.push(each)
    })
    for (const chunk of part.nests) {
      const entry = nests.get(chunk.placement)
      if (entry === undefined) continue
      for (const each of chunk.on) entry.on.add(each)
      entry.drawn += chunk.drawn
    }
  }
  const findings = (): ReadonlyArray<FootageFinding> => [...clipFindings(), ...nestFindings()]
  /** Whether a frame's picture before nests are drawn into it is needed: only for a cut that plays nests. */
  const playsNests = nests.size > 0
  return { frame, snapshot, absorb, findings, playsNests }
}

/** A frame's picture before the nests it draws are drawn into it, for a cut that plays nests: none when it fails, as the check names it. */
const unnestedAt = <E>(
  prepared: Composition.Prepared<E>,
  footage: { readonly playsNests: boolean },
  frame: number,
): Effect.Effect<Scene.Node | undefined> => {
  const unnested = prepared[CompositionInternal.UnnestedId]
  return !footage.playsNests || unnested === undefined
    ? Effect.undefined
    : unnested(Composition.FrameIndex.make(frame)).pipe(
        Effect.map(({ root }): Scene.Node | undefined => root),
        Effect.orElseSucceed(() => undefined),
      )
}

/** The footage of a nest, watched over its own frames, in its own time: one that fails to build is skipped, as the film's check names it. */
const nestFootage = Effect.fnUntraced(function* <E>(prepared: Composition.Prepared<E>, name: string) {
  const footage = watchFootage(prepared, name)
  for (let frame = 0; frame < prepared.video.durationInFrames; frame++) {
    const built = yield* Effect.exit(prepared.sceneAt(Composition.FrameIndex.make(frame)))
    if (Exit.isSuccess(built)) footage.frame(frame, built.value.root, yield* unnestedAt(prepared, footage, frame))
  }
  return footage.findings()
})

const declare = {
  font: (key: string) => `Font "${key}" isn't declared: add a file for it to assets.fonts, under "${key}"`,
  image: (key: string) =>
    `Image "${key}" isn't declared: add the value Assets.image("${key}", …) makes to assets.images`,
  video: (key: string) =>
    `Video "${key}" isn't declared: add the value Assets.video("${key}", …) makes to assets.videos`,
  source: (key: string) => `Source of pixels "${key}" isn't declared: add the source it names to assets.sources`,
  filter: (key: string) => `Filter "${key}" isn't declared: add the filter it names to assets.sources`,
} as const

// Every picture as an empty link: writing the SVG needs no decoded frame. SVG images are drawn, as
// they would be.
const placeholders = (assets: Composition.Prepared<unknown>["assets"]): Svg.Hrefs => ({
  image: (id) => {
    const image = assets.images.get(id)
    return image?.type === "image/svg+xml" ? Svg.inline(image, () => "") : ""
  },
  video: () => "",
})

// Where the lines of each text sit on one frame, for telling text that holds still from text that moves.
const beforeOf = (laid: ReadonlyArray<Svg.Laid>): Before => {
  const at = new Map<string, Placed>()
  const saying = new Map<string, ReadonlyArray<Placed>>()
  for (const { node, text } of laid) {
    if (text?.lines === undefined || text.whole === undefined) continue
    const where = { lines: text.lines, whole: text.whole }
    at.set(node, where)
    saying.set(text.text, [...(saying.get(text.text) ?? []), where])
  }
  return { at, saying }
}

/**
 * Checks a contiguous slice `[from, to)` of a prepared composition's frames, returning a `Part`
 * that `merge` combines with other slices into the same `Report` a single-process check produces.
 */
export const checkRange = Effect.fnUntraced(function* <E>(
  prepared: Composition.Prepared<E>,
  options: RangeOptions = {},
): Effect.fn.Return<Part> {
  const { assets } = prepared
  const declared = {
    font: new Set(Object.keys(assets.fonts.families)),
    image: new Set<string>(assets.images.keys()),
    video: new Set<string>(assets.videos.keys()),
    source: new Set(assets.sources.keys()),
    filter: new Set(assets.filters.keys()),
  }
  const undeclared = new Map<string, { -readonly [K in keyof Undeclared]: Undeclared[K] }>()
  const broken = new Map<string, { -readonly [K in keyof Broken]: Broken[K] }>()
  const picture = new Map<
    string,
    {
      readonly firstId: string
      lastId: string
      readonly sinceBeforeStart: boolean
      readonly finding: { -readonly [K in keyof Finding]: Finding[K] }
    }
  >()
  const { width, height, durationInFrames } = prepared.video
  const from = Math.max(0, Math.min(durationInFrames, options.from ?? 0))
  const to = Math.max(from, Math.min(durationInFrames, options.to ?? durationInFrames))
  const whole: Box = { left: 0, top: 0, right: width, bottom: height }
  const margins =
    typeof options.safeArea === "number"
      ? { top: options.safeArea, right: options.safeArea, bottom: options.safeArea, left: options.safeArea }
      : options.safeArea
  const safe: Box | undefined =
    margins === undefined
      ? undefined
      : {
          left: width * margins.left,
          top: height * margins.top,
          right: width * (1 - margins.right),
          bottom: height * (1 - margins.bottom),
        }
  // The shot a frame shows, but none while a transition blends two: what's found then may be in either.
  const within = (frame: number, span: { readonly startFrame: number; readonly durationInFrames: number }) =>
    frame >= span.startFrame && frame < span.startFrame + span.durationInFrames
  const shotAt = (frame: number) =>
    prepared.scenes.some(({ transition }) => transition !== undefined && within(frame, transition))
      ? undefined
      : prepared.scenes.find((scene) => within(frame, scene))?.name
  // An SVG's text is set when it loads: in the default font where it asks for one there isn't.
  // A film with no font has no SVG with text: it fails to load.
  const fallback = assets.fonts.defaultFamily ?? ""
  const drawnIn = assets.fonts.families[fallback]?.face.family ?? fallback
  const svgOf = (asset: Scene.AssetId) => {
    const image = assets.images.get(asset)
    return image?.type === "image/svg+xml" ? { missingFonts: image.drawing.missingFonts, drawnIn } : undefined
  }
  const footage = watchFootage(prepared, undefined)
  // The pictures' natural sizes, which layout sizes them by.
  const sizes = Layout.sizesOf(assets)
  // Where the lines of each text were on the frame before, by the place in the tree and by what they
  // say, to tell text that holds still from text that moves. For a slice starting mid-film, prime
  // from the latest frame before `from` that builds, matching single-process state.
  let before: Before = { at: new Map(), saying: new Map() }
  if (from > 0) {
    for (let prior = from - 1; prior >= 0; prior--) {
      const built = yield* Effect.exit(prepared.sceneAt(Composition.FrameIndex.make(prior)))
      if (Exit.isFailure(built)) continue
      const layout = Layout.lay(built.value, assets.fonts, sizes)
      before = beforeOf(Svg.layoutFrom(layout, assets.fonts))
      break
    }
  }
  const checked = options.checked ?? (() => Effect.void)
  for (let frame = from; frame < to; frame++) {
    yield* checked(frame - from)
    const built = yield* Effect.exit(prepared.sceneAt(Composition.FrameIndex.make(frame)))
    if (Exit.isFailure(built)) {
      const { code, message } = problemOf(Cause.squash(built.cause))
      const seen = broken.get(message)
      if (seen === undefined) broken.set(message, { firstFrame: frame, frames: 1, code, message })
      else seen.frames++
      continue
    }
    // The picture, as the renderer lays it out: what can't be laid out is found below, node by node.
    const layout = Layout.lay(built.value, assets.fonts, sizes)
    // Text without a font can only occur when the composition has no default font; otherwise
    // `Svg.write` always resolves a face (or fails with MissingAsset, which `undeclared` names).
    const stopped =
      layout.errors.length > 0 || assets.fonts.defaultFamily !== undefined
        ? undefined
        : yield* Svg.write({
            scene: layout.frame,
            fonts: assets.fonts,
            hrefs: placeholders(assets),
            filters: assets.filters,
          }).pipe(
            Effect.as(undefined),
            Effect.catchTag("TextWithoutFontError", (error) => Effect.succeed(error)),
            // What else stops writing it, a name it doesn't declare, is found below.
            Effect.orElseSucceed(() => undefined),
          )
    const laid = Svg.layoutFrom(layout, assets.fonts)
    // Text with no font is found in the picture, below, where the layout reaches it. Where it doesn't,
    // as text the layout passes by because it can't show, the render still stops on it: it's broken.
    const unreached =
      stopped?._tag === "TextWithoutFontError" &&
      laid.some(({ node, text }) => node === stopped.node && text?.fontless === true)
        ? undefined
        : stopped
    if (unreached !== undefined) {
      const id = `${unreached._tag}:${unreached.node}`
      const seen = broken.get(id)
      if (seen === undefined) {
        const { code, message } = problemOf(unreached.inFrame(Composition.FrameIndex.make(frame)))
        broken.set(id, { firstFrame: frame, frames: 1, code, message })
      } else seen.frames++
    }
    // The picture: each finding once for a node and its shot, missing characters once for the
    // characters, whatever text they're in, and an SVG's missing fonts once for the image, wherever
    // it's drawn.
    const shot = shotAt(frame)
    for (const { sinceBefore = false, ...found } of pictureOf(laid, layout, before, whole, safe, svgOf)) {
      const id =
        found.missing === undefined
          ? `${found.code}|${found.node}|${shot ?? ""}`
          : `${found.code}|${found.asset ?? ""}|${found.missing.join("\n")}|${shot ?? ""}`
      let seen = picture.get(id)
      // The same text the frame before at another place in the tree, which moves as what's around it
      // comes and goes: the same finding.
      // Missing characters are told apart by the characters, not the text: never moved.
      const moved =
        seen === undefined && found.text !== undefined && found.missing === undefined
          ? [...picture].find(
              ([, earlier]) =>
                earlier.finding.code === found.code &&
                earlier.finding.text === found.text &&
                earlier.finding.shot === shot &&
                earlier.finding.lastFrame === frame - 1,
            )
          : undefined
      if (moved !== undefined) {
        picture.delete(moved[0])
        moved[1].lastId = id
        picture.set(id, moved[1])
        seen = moved[1]
      }
      if (seen === undefined) {
        // Text that held still from the frame before, and was found so there too, in the same shot.
        const since = sinceBefore && frame > 0 && shotAt(frame - 1) === shot ? frame - 1 : frame
        picture.set(id, {
          firstId: id,
          lastId: id,
          sinceBeforeStart: frame === from && since === frame - 1,
          finding: {
            ...found,
            ...(shot === undefined ? {} : { shot }),
            firstFrame: since,
            lastFrame: frame,
            frames: frame - since + 1,
          },
        })
      } else if (seen.finding.lastFrame !== frame) {
        // Found twice in a frame, as two labels missing the same characters are, it's one frame.
        // Back after a gap, held still from the frame before in the same shot, it was there too.
        const back = sinceBefore && seen.finding.lastFrame < frame - 1 && shotAt(frame - 1) === shot
        seen.finding.lastFrame = frame
        seen.finding.frames += back ? 2 : 1
      }
    }
    before = beforeOf(laid)
    footage.frame(frame, built.value.root, yield* unnestedAt(prepared, footage, frame))
    // Each name once a frame.
    const named = new Map(
      references(built.value.root).map((reference) => [`${reference.kind}:${reference.key}`, reference]),
    )
    for (const [id, { kind, key }] of named) {
      if (declared[kind].has(key)) continue
      const seen = undeclared.get(id)
      if (seen === undefined) {
        undeclared.set(id, { kind, key, firstFrame: frame, lastFrame: frame, frames: 1, message: declare[kind](key) })
      } else {
        seen.lastFrame = frame
        seen.frames++
      }
    }
  }
  yield* checked(to - from)
  return {
    from,
    to,
    undeclared: [...undeclared.entries()].map(([id, entry]) => ({ id, entry })),
    broken: [...broken.entries()].map(([id, entry]) => ({ id, entry })),
    picture: [...picture.values()],
    footage: footage.snapshot(),
  }
})

/** Combines checked frame slices covering `[0, durationInFrames)` into a complete `Report`. */
export const merge = Effect.fnUntraced(function* <E>(
  prepared: Composition.Prepared<E>,
  parts: ReadonlyArray<Part>,
): Effect.fn.Return<Report> {
  const ordered = [...parts].sort((a, b) => a.from - b.from)
  const undeclared = new Map<string, { -readonly [K in keyof Undeclared]: Undeclared[K] }>()
  const broken = new Map<string, { -readonly [K in keyof Broken]: Broken[K] }>()
  const picture = new Map<string, { -readonly [K in keyof Finding]: Finding[K] }>()
  const footage = watchFootage(prepared, undefined)
  for (const part of ordered) {
    for (const { id, entry } of part.undeclared) {
      const seen = undeclared.get(id)
      if (seen === undefined) undeclared.set(id, { ...entry })
      else {
        seen.lastFrame = Math.max(seen.lastFrame, entry.lastFrame)
        seen.frames += entry.frames
      }
    }
    for (const { id, entry } of part.broken) {
      const seen = broken.get(id)
      if (seen === undefined) broken.set(id, { ...entry })
      else seen.frames += entry.frames
    }
    for (const { firstId, lastId, sinceBeforeStart, finding } of part.picture) {
      let existingKey: string | undefined = picture.has(firstId) ? firstId : undefined
      let existing = existingKey === undefined ? undefined : picture.get(existingKey)
      if (existing === undefined && finding.text !== undefined && finding.missing === undefined) {
        const createdAt = sinceBeforeStart ? finding.firstFrame + 1 : finding.firstFrame
        if (createdAt === part.from) {
          const moved = [...picture].find(
            ([, earlier]) =>
              earlier.code === finding.code &&
              earlier.text === finding.text &&
              earlier.shot === finding.shot &&
              earlier.lastFrame === part.from - 1,
          )
          if (moved !== undefined) {
            existingKey = moved[0]
            existing = moved[1]
          }
        }
      }
      if (existing !== undefined && existingKey !== undefined) {
        const overlap = sinceBeforeStart && existing.lastFrame === finding.firstFrame ? 1 : 0
        existing.lastFrame = Math.max(existing.lastFrame, finding.lastFrame)
        existing.frames += finding.frames - overlap
        if (existingKey !== lastId && !picture.has(lastId)) {
          picture.delete(existingKey)
          picture.set(lastId, existing)
        }
      } else {
        picture.set(lastId, { ...finding })
      }
    }
    footage.absorb(part.footage)
  }
  return {
    frames: prepared.video.durationInFrames,
    undeclared: [...undeclared.values()],
    broken: [...broken.values()],
    picture: [...picture.values()].sort((a, b) => a.firstFrame - b.firstFrame),
    footage: [
      ...footage.findings(),
      ...(yield* Effect.forEach(Scenes.nestsOf(prepared), ([name, nest]) => nestFootage(nest, name))).flat(),
    ],
  }
})

/** Builds the Scene IR of each of a prepared composition's frames, and says what isn't declared and what doesn't fit. */
export const check = Effect.fnUntraced(function* <E>(prepared: Composition.Prepared<E>, options: Options = {}) {
  const part = yield* checkRange(prepared, options)
  return yield* merge(prepared, [part])
})

/** `corte check` found something: its report is out already. */
export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {
  message: Schema.String,
  /** Its report is out already: say nothing more on stdout. */
  reported: Schema.Literal(true),
}) {}
