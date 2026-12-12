import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as DrawnBy from "../internal/drawn-by.ts"
import * as Measure from "../internal/measure.ts"
import * as Vector from "../internal/vector.ts"
import { FrameIndex } from "../internal/frame.ts"
import * as SvgPath from "../internal/path-data.ts"
import * as Pixels from "../pixels.ts"
import type * as Scene from "../scene.ts"
import * as Metrics from "../text/metrics.ts"
import type * as Assets from "./assets.ts"
import * as Drawn from "./drawn.ts"
import * as Layout from "./layout.ts"
import { layoutText, paddingOf, type Placed, textBounds } from "./text-lines.ts"

const assetKinds = {
  font: "Font",
  image: "Image",
  video: "Video",
  source: "Source of pixels",
  filter: "Filter",
} as const

/**
 * A frame names a font, image, video, source of pixels or filter its composition never declared.
 *
 * @category errors
 */
export class MissingAsset extends Schema.TaggedError<MissingAsset>()("MissingAsset", {
  kind: Schema.Literals(["font", "image", "video", "source", "filter"]),
  /** The key it was asked for by, which the composition's assets don't declare. */
  key: Schema.String,
}) {
  override get message(): string {
    const declared = `${assetKinds[this.kind]} "${this.key}" is not declared in the composition assets`
    // A film's own filter is declared beside its sources; corte's own are always there.
    return this.kind === "filter" ? `${declared}: declare it in assets.sources` : declared
  }
}

/**
 * Text that names no font, in a film that declares none and couldn't download Google's Inter, which
 * it would be set in by default: `assets.fonts` needs a font to set it in, or Inter needs to download. `Svg.render` fails with it, and a render, a strip or `corte frame` adds the frame.
 *
 * @category errors
 */
export class TextWithoutFontError extends Schema.TaggedError<TextWithoutFontError>("corte/Svg/TextWithoutFontError")(
  "TextWithoutFontError",
  {
    /** Where the text is in the frame, as `corte inspect` prints the frame. */
    node: Schema.String,
    /** What it says. */
    text: Schema.String,
    /** The frame it happened in, once a render, a strip or `corte frame` knows it. */
    frame: Schema.optionalKey(FrameIndex),
    /** Why Google's Inter, which a film that declares no font is set in, isn't there. */
    unavailable: Schema.optionalKey(Schema.String),
  },
) {
  override get message(): string {
    const said = JSON.stringify(this.text.length > 40 ? `${this.text.slice(0, 39)}…` : this.text)
    const where = this.frame === undefined ? "" : ` in frame ${this.frame}`
    const why =
      this.unavailable === undefined
        ? ""
        : `, and Google's Inter, which it would be set in, didn't download (${this.unavailable})`
    return `Text ${said} at ${this.node}${where} has no font: assets.fonts declares none${why}. Connect once to download Inter, or declare a font`
  }

  /** The same error, naming the frame it happened in. */
  inFrame(frame: FrameIndex): TextWithoutFontError {
    const { node, text, unavailable } = this
    return new TextWithoutFontError({ node, text, frame, ...(unavailable === undefined ? {} : { unavailable }) })
  }
}

/**
 * How the SVG refers to the frame's pictures, as the rasterizer registered them.
 *
 * @category models
 */
export interface Hrefs {
  /** A picture's href, or, for an SVG image, the markup the frame draws inline, `Svg.inline`. */
  readonly image: (asset: Drawn.AssetId) => string | Inline | undefined
  readonly video: (asset: Drawn.AssetId, time: number) => string | undefined
}

/**
 * An SVG image as a frame draws it inline: its size and its markup, each picture it embeds given
 * the href the rasterizer gives it.
 *
 * @category models
 */
export interface Inline {
  readonly width: number
  readonly height: number
  readonly markup: string
}

/**
 * An SVG image, ready to draw inline: its drawing, each picture it embeds given the href `href`
 * gives it, by its index in the drawing's `pictures`. The rasterizer makes it once for each SVG image,
 * and gives it from `Hrefs.image`.
 *
 * @category rendering
 */
export const inline = (image: Assets.VectorImage, href: (index: number) => string): Inline => ({
  width: image.width,
  height: image.height,
  markup: Vector.withHrefs(image.drawing.content, href),
})

/** Per-frame `<defs>`: gradients, clips, masks and filters, each under an id unique to the frame. */
interface Definitions {
  readonly entries: Array<string>
}

/**
 * A layer drawn to pixels: their image href, and the box they cover in the layer group's own
 * coordinates.
 *
 * @category models
 */
export interface Layer {
  readonly href: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly sampling: Drawn.Sampling
  readonly opacity?: number
}

/**
 * A frame's layers, drawn: `resolveLayers` makes them, and `render` shows each in place of its
 * group's children. Keyed by where each layer group is in the frame.
 *
 * @category models
 */
export type Layers = ReadonlyMap<string, Layer>

const noLayers: Layers = new Map()

// Where a node is in its frame: the root, then a child's index, a mask's or an input's, at every
// level down.
const rootPath = "r"
/** A child's path: its own, or its group's for the child of a group that is its effects. */
const childPath = (group: Drawn.Group, path: string, index: number) => (group.same === true ? path : `${path}.${index}`)
const maskPath = (path: string, index: number) => `${path}~${index}`
const inputPath = (path: string, index: number) => `${path}:${index}`

interface Context {
  readonly fonts: Metrics.Fonts
  /** Only a render writes markup. Font validation follows the same visibility and layer rules. */
  readonly output?: { readonly defs: Definitions; readonly hrefs: Hrefs }
  readonly layers: Layers
  /** Where the node being drawn is in the frame. */
  readonly path: string
  /** Where the node's drawing lands in the frame, and where it can still show. */
  readonly sight: Sight
}

/** Errors drawing a node can fail with. */
type DrawError = MissingAsset | TextWithoutFontError

const escapeXml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")

/** Adds a definition and returns its id, for what refers to it by `#id`. */
const identify = (defs: Definitions, prefix: string, body: (id: string) => string) => {
  const id = `${prefix}${defs.entries.length}`
  defs.entries.push(body(id))
  return id
}

const define = (defs: Definitions, prefix: string, body: (id: string) => string) =>
  `url(#${identify(defs, prefix, body)})`

const stops = (gradient: Drawn.Gradient) =>
  gradient.stops
    .map(
      ({ offset, color, opacity }) =>
        `<stop offset="${offset}" stop-color="${color}"${opacity === undefined ? "" : ` stop-opacity="${opacity}"`}/>`,
    )
    .join("")

const paint = (fill: Drawn.Fill, defs: Definitions): string => {
  if (typeof fill === "string") return fill
  return fill._tag === "Linear"
    ? define(
        defs,
        "g",
        (id) =>
          `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" ` +
          `x1="${fill.from.x}" y1="${fill.from.y}" x2="${fill.to.x}" y2="${fill.to.y}">${stops(fill)}</linearGradient>`,
      )
    : define(
        defs,
        "g",
        (id) =>
          `<radialGradient id="${id}" gradientUnits="userSpaceOnUse" ` +
          `cx="${fill.center.x}" cy="${fill.center.y}" r="${fill.radius}"` +
          (fill.radiusY === undefined || fill.radius === 0
            ? ""
            : ` gradientTransform="translate(${fill.center.x} ${fill.center.y}) ` +
              `scale(1 ${fill.radiusY / fill.radius}) translate(${-fill.center.x} ${-fill.center.y})"`) +
          `>${stops(fill)}</radialGradient>`,
      )
}

const strokeOf = (stroke: Drawn.Stroke | undefined) =>
  stroke === undefined || stroke.width === 0
    ? ""
    : ` stroke="${stroke.color}" stroke-width="${stroke.width}"` +
      (stroke.cap === undefined ? "" : ` stroke-linecap="${stroke.cap}"`) +
      (stroke.join === undefined ? "" : ` stroke-linejoin="${stroke.join}"`) +
      (stroke.miterLimit === undefined ? "" : ` stroke-miterlimit="${stroke.miterLimit}"`) +
      (stroke.dash === undefined ? "" : ` stroke-dasharray="${stroke.dash.join(" ")}"`) +
      (stroke.dashOffset === undefined ? "" : ` stroke-dashoffset="${stroke.dashOffset}"`) +
      (stroke.opacity === undefined ? "" : ` stroke-opacity="${stroke.opacity}"`)

const shape = ({ fill, fillOpacity, stroke, opacity }: Drawn.ShapeStyle, defs: Definitions) =>
  [
    ` fill="${fill === undefined ? "none" : paint(fill, defs)}"`,
    fillOpacity === undefined ? "" : ` fill-opacity="${fillOpacity}"`,
    strokeOf(stroke),
    opacity === undefined ? "" : ` opacity="${opacity}"`,
  ].join("")

// Text names fonts by the composition's keys; renderers pick faces by family, weight and style.
const faceOf = (fonts: Metrics.Fonts, key: string) => {
  const metrics = fonts.families[key]
  return metrics === undefined ? Effect.fail(new MissingAsset({ kind: "font", key })) : Effect.succeed(metrics)
}

// The face text is set in: the one it names, or the default; a film that declares no font has none.
const textFaceOf = (fonts: Metrics.Fonts, family: string | undefined, node: string, text: string) => {
  const key = family ?? fonts.defaultFamily
  return key === undefined
    ? Effect.fail(
        new TextWithoutFontError({
          node,
          text,
          ...(fonts.unavailable === undefined ? {} : { unavailable: fonts.unavailable }),
        }),
      )
    : faceOf(fonts, key)
}

const faceAttributes = ({ face }: Metrics.Metrics) =>
  ` font-family="${escapeXml(Vector.cssFamily(face.family))}" font-weight="${face.weight}"${face.style === "normal" ? "" : ` font-style="${face.style}"`}`

const rectAround = (
  box: Drawn.TextBox,
  area: { readonly left: number; readonly top: number; readonly width: number; readonly height: number },
  defs: Definitions,
) => {
  const pad = paddingOf(box)
  return (
    `<rect x="${area.left - pad.x}" y="${area.top - pad.y}" width="${area.width + pad.x * 2}" ` +
    `height="${area.height + pad.y * 2}" rx="${box.radius ?? 0}"${shape(box, defs)}/>`
  )
}

/**
 * How far fitted text may paint past the box its lines are measured to cover: glyphs past the
 * metrics, badges past the line, the strokes of the text, its box and its badges, and extra advance
 * from shaping characters outside the usual sample.
 */
const textReach = (node: Drawn.Text, fonts: Metrics.Fonts): Spread => {
  const { fontSize, stroke, box } = node
  // Glyphs can reach past the metrics a line is measured with, badges past the line, and the
  // strokes of the text's box and its badges past the boxes.
  const runs = node.runs ?? []
  const largest = Math.max(fontSize, ...runs.map((run) => run.fontSize ?? 0))
  const badgeReach = Math.max(
    0,
    ...runs.map(({ box }) =>
      box === undefined ? 0 : Math.max(paddingOf(box).x, paddingOf(box).y) + strokeReach(box.stroke),
    ),
  )
  const ink = largest / 2 + badgeReach + Math.max(strokeReach(stroke), strokeReach(box?.stroke))
  // The renderer shapes the run, which can give characters more room than their individual
  // advances. Keep the 2 em allowance outside the usual sample and for missing widths.
  const whole: ReadonlyArray<Drawn.Run> = node.runs ?? [{ text: node.text }]
  const shaping = whole.reduce((reach, run) => {
    const metrics = Metrics.metricsOf(fonts, run.family ?? node.family)
    if (metrics === undefined) return reach
    const size = run.fontSize ?? fontSize
    let extra = 0
    for (const character of run.text) {
      if (character === "\n") continue
      const advance = metrics.advances[character]
      if (advance === undefined || !Metrics.defaultSample.has(character)) {
        // A wider advance can move the following glyph without reducing ink on the left.
        const width = Math.min(advance ?? metrics.fallback, metrics.fallback)
        extra += Math.max(0, 2 - width)
      }
    }
    return reach + extra * size
  }, 0)
  return { x: ink + shaping, y: ink }
}

const drawText = Effect.fnUntraced(function* (given: Drawn.Text, context: Context) {
  const { fonts, output } = context
  const node = given
  const { x, y, fontSize, fill, opacity = 1, anchor, letterSpacing, stroke, box } = node
  // Text too small or too faded to show sets nothing, so it needs no font, as `Svg.layout` and
  // `corte check` pass it by.
  if (fontSize === 0 || opacity === 0) return undefined
  const lineFace = yield* textFaceOf(fonts, node.family, context.path, node.text)
  // Every font the text names must be declared, whether or not it shows in this frame.
  yield* Effect.forEach(node.runs ?? [], ({ family }) => (family === undefined ? Effect.void : faceOf(fonts, family)), {
    discard: true,
  })
  const layout = layoutText(node, fonts)
  const seen = visible(context, grow(textBounds(node, layout), textReach(node, fonts)), opacity)
  if (seen === undefined) return undefined
  if (output === undefined) return drawnLeaf("", seen)
  const { defs } = output
  const styled = node.runs !== undefined
  const span = Effect.fnUntraced(function* (piece: Placed, position: string) {
    const { run } = piece
    const runFace = run.family === undefined ? "" : faceAttributes(yield* faceOf(fonts, run.family))
    const runSize = run.fontSize === undefined ? "" : ` font-size="${run.fontSize}"`
    const runFill = run.fill === undefined ? "" : ` fill="${paint(run.fill, defs)}"`
    const runOpacity = run.opacity === undefined ? "" : ` opacity="${run.opacity}"`
    const attributes = `${position}${runSize}${runFill}${runFace}${runOpacity}`
    return attributes === "" ? escapeXml(piece.text) : `<tspan${attributes}>${escapeXml(piece.text)}</tspan>`
  })
  // One line without badges flows as SVG text, so the renderer's own shaping sets its width.
  // Several lines start a chunk each at `x`, still anchored by the renderer. Lines with badges place
  // every piece themselves.
  const body =
    layout.simple && !styled
      ? escapeXml(node.text)
      : layout.simple
        ? (yield* Effect.forEach(layout.lines[0]?.pieces ?? [], (piece) => span(piece, ""))).join("")
        : (yield* Effect.forEach(
            layout.lines,
            Effect.fnUntraced(function* (line) {
              if (line.badges) {
                return (yield* Effect.forEach(line.pieces, (piece) =>
                  span(piece, ` x="${piece.x}" y="${piece.baseline}"`),
                )).join("")
              }
              const pieces = yield* Effect.forEach(line.pieces, (piece) => span(piece, ""))
              return `<tspan x="${x}" y="${line.baseline}"${anchor === undefined || anchor === "start" ? "" : ` text-anchor="${anchor}"`}>${pieces.join("")}</tspan>`
            }),
          )).join("")
  const align = !layout.simple || anchor === undefined || anchor === "start" ? "" : ` text-anchor="${anchor}"`
  const position = layout.simple ? ` x="${x}" y="${y}"` : ""
  const { bounds } = layout
  const textBox =
    box === undefined
      ? ""
      : rectAround(
          box,
          { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.bottom - bounds.top },
          defs,
        )
  const badges = layout.lines
    .flatMap(({ pieces }) => pieces)
    .flatMap(({ run, x, baseline, ascent, descent, width }) =>
      run.box === undefined
        ? []
        : [rectAround(run.box, { left: x, top: baseline - ascent, width, height: ascent + descent }, defs)],
    )
    .join("")
  const boxed = textBox !== "" || badges !== ""
  // Keep spaces as written: a caption or a code line means its double spaces.
  const text =
    `<text${position} font-size="${fontSize}" fill="${paint(fill, defs)}"${boxed ? "" : ` opacity="${opacity}"`}` +
    `${faceAttributes(lineFace)}${align}${letterSpacing === undefined ? "" : ` letter-spacing="${letterSpacing}"`}` +
    `${strokeOf(stroke)} xml:space="preserve">${body}</text>`
  // A label fades as one: its text with its box and badges.
  return drawnLeaf(
    boxed ? `<g${opacity === 1 ? "" : ` opacity="${opacity}"`}>${textBox}${badges}${text}</g>` : text,
    seen,
  )
})

// Text along a curve: the renderer sets each glyph on the curve, so nothing is measured here.
const drawTextAlong = Effect.fnUntraced(function* (node: Drawn.TextPath, context: Context) {
  const { fonts, output } = context
  const { x, y, fontSize, fill, opacity = 1, anchor, letterSpacing, stroke, path } = node
  // Text too small or too faded to show sets nothing, so it needs no font, as `Svg.layout` and
  // `corte check` pass it by.
  if (fontSize === 0 || opacity === 0) return undefined
  const face = yield* textFaceOf(fonts, node.family, context.path, node.text)
  const bounds = boundsOf(node, fonts)
  const seen = visible(context, bounds === undefined ? undefined : grow(bounds, strokeReach(stroke)), opacity)
  if (seen === undefined) return undefined
  if (output === undefined) return drawnLeaf("", seen)
  const { defs } = output
  const curve = identify(defs, "t", (id) => `<path id="${id}" d="${escapeXml(path.d)}"/>`)
  return drawnLeaf(
    `<text transform="translate(${x} ${y})" font-size="${fontSize}" fill="${paint(fill, defs)}" opacity="${opacity}"` +
      `${faceAttributes(face)}${anchor === undefined || anchor === "start" ? "" : ` text-anchor="${anchor}"`}` +
      `${letterSpacing === undefined ? "" : ` letter-spacing="${letterSpacing}"`}${strokeOf(stroke)} xml:space="preserve">` +
      `<textPath xlink:href="#${curve}" startOffset="${(path.offset ?? 0) * 100}%">${escapeXml(node.text)}</textPath></text>`,
    seen,
  )
})

// Bounds: the box a node covers in its parent's coordinates.

/**
 * A box, from its left and top edges to its right and bottom ones.
 *
 * @category models
 */
export interface Bounds {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

const union = (all: ReadonlyArray<Bounds | undefined>): Bounds | undefined => {
  const present = all.filter((bounds) => bounds !== undefined)
  return present.length === 0
    ? undefined
    : {
        left: Math.min(...present.map(({ left }) => left)),
        top: Math.min(...present.map(({ top }) => top)),
        right: Math.max(...present.map(({ right }) => right)),
        bottom: Math.max(...present.map(({ bottom }) => bottom)),
      }
}

const pathBounds = (d: string): Bounds | undefined => SvgPath.extent(d)

// Transforms: one affine map per group, which the SVG, the bounds and the layers all agree on.

/**
 * An affine map as SVG writes one: x' = a x + c y + e, y' = b x + d y + f.
 *
 * @category models
 */
export interface Affine {
  readonly a: number
  readonly b: number
  readonly c: number
  readonly d: number
  readonly e: number
  readonly f: number
}

const identity: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }

const moved = (x: number, y: number): Affine => ({ a: 1, b: 0, c: 0, d: 1, e: x, f: y })

/** `outer` after `inner`: a point goes through `inner` first. */
const compose = (outer: Affine, inner: Affine): Affine => ({
  a: outer.a * inner.a + outer.c * inner.b,
  b: outer.b * inner.a + outer.d * inner.b,
  c: outer.a * inner.c + outer.c * inner.d,
  d: outer.b * inner.c + outer.d * inner.d,
  e: outer.a * inner.e + outer.c * inner.f + outer.e,
  f: outer.b * inner.e + outer.d * inner.f + outer.f,
})

const degrees = (angle: number) => (angle * Math.PI) / 180

// A transform and a clip have no tag: each is one of two shapes, told apart by the key only one of
// them has, which counts only when it's set.

/** Whether a transform is a matrix rather than parts. */
const isMatrix = (transform: Drawn.Transform): transform is Drawn.Matrix =>
  "matrix" in transform && transform.matrix !== undefined

/** Whether a clip is a path rather than a rectangle. */
const isClipPath = (clip: Drawn.Clip): clip is Drawn.ClipPath => "d" in clip && clip.d !== undefined

/** A transform as a map of points, and as the SVG operations that write it. */
interface SvgTransform {
  readonly affine: Affine
  readonly operations: ReadonlyArray<string>
}

/** The SVG operation that moves by `by`, or nothing for no move. */
const shifted = (by: { readonly x: number; readonly y: number } | undefined) =>
  by === undefined || (by.x === 0 && by.y === 0) ? undefined : `translate(${by.x} ${by.y})`

/**
 * A transform's map and the SVG operations that write it, in one order: around the origin, a
 * point is scaled, slanted by skewX and then skewY, then turned. SVG applies its list from the
 * right, so the operations are written turn first.
 */
const transformOf = (transform: Drawn.Transform): SvgTransform => {
  if (isMatrix(transform)) {
    const [a, b, c, d, e, f] = transform.matrix
    return { affine: { a, b, c, d, e, f }, operations: [`matrix(${a} ${b} ${c} ${d} ${e} ${f})`] }
  }
  const { scale, scaleX, scaleY, skewX, skewY, rotation, origin } = transform
  const across = (scale ?? 1) * (scaleX ?? 1)
  const down = (scale ?? 1) * (scaleY ?? 1)
  const turn = degrees(rotation ?? 0)
  const parts: ReadonlyArray<readonly [Affine, string | undefined]> = [
    [moved(origin?.x ?? 0, origin?.y ?? 0), shifted(origin)],
    [
      { a: Math.cos(turn), b: Math.sin(turn), c: -Math.sin(turn), d: Math.cos(turn), e: 0, f: 0 },
      rotation === undefined ? undefined : `rotate(${rotation})`,
    ],
    [
      { a: 1, b: Math.tan(degrees(skewY ?? 0)), c: 0, d: 1, e: 0, f: 0 },
      skewY === undefined ? undefined : `skewY(${skewY})`,
    ],
    [
      { a: 1, b: 0, c: Math.tan(degrees(skewX ?? 0)), d: 1, e: 0, f: 0 },
      skewX === undefined ? undefined : `skewX(${skewX})`,
    ],
    [
      { a: across, b: 0, c: 0, d: down, e: 0, f: 0 },
      scaleX === undefined && scaleY === undefined
        ? scale === undefined
          ? undefined
          : `scale(${scale})`
        : `scale(${across} ${down})`,
    ],
    [
      moved(-(origin?.x ?? 0), -(origin?.y ?? 0)),
      shifted(origin === undefined ? undefined : { x: -origin.x, y: -origin.y }),
    ],
  ]
  return {
    affine: parts.reduce((outer, [inner]) => compose(outer, inner), identity),
    operations: parts.flatMap(([, operation]) => (operation === undefined ? [] : [operation])),
  }
}

/** What a group's translate and transform do to its children, in the order `drawGroup` writes them. */
const affineOf = ({ translate, transform }: Drawn.Group): Affine => {
  const shift = translate === undefined ? identity : moved(translate.x, translate.y)
  return transform === undefined ? shift : compose(shift, transformOf(transform).affine)
}

/** The most a map stretches anything, in any direction: its largest singular value. */
const stretchOf = ({ a, b, c, d }: Affine) => {
  const sum = a * a + b * b + c * c + d * d
  const determinant = a * d - b * c
  return Math.sqrt((sum + Math.sqrt(Math.max(0, sum * sum - 4 * determinant * determinant))) / 2)
}

/**
 * The map that undoes this one, or nothing for one that flattens the plane to a line or a point. A
 * map that only shrinks the plane a great deal still has one: a group inside can scale it back up.
 */
const invert = ({ a, b, c, d, e, f }: Affine): Affine | undefined => {
  const determinant = a * d - b * c
  const back = {
    a: d / determinant,
    b: -b / determinant,
    c: -c / determinant,
    d: a / determinant,
    e: (c * f - d * e) / determinant,
    f: (b * e - a * f) / determinant,
  }
  return Object.values(back).every(Number.isFinite) ? back : undefined
}

const isIdentity = ({ a, b, c, d, e, f }: Affine) => a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0

const matrix = ({ a, b, c, d, e, f }: Affine) => `matrix(${a} ${b} ${c} ${d} ${e} ${f})`

/** A `transform` attribute for a map, or none for the identity. */
const transformTo = (map: Affine) => (isIdentity(map) ? "" : ` transform="${matrix(map)}"`)

/** The box a map takes a box to: the one around its four corners. */
const through = (bounds: Bounds, { a, b, c, d, e, f }: Affine): Bounds => {
  const xs = [bounds.left, bounds.right].flatMap((x) => [bounds.top, bounds.bottom].map((y) => a * x + c * y + e))
  const ys = [bounds.left, bounds.right].flatMap((x) => [bounds.top, bounds.bottom].map((y) => b * x + d * y + f))
  return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) }
}

/** Along both axes, or each by its own. */
type Spread = number | { readonly x: number; readonly y: number }

const grow = (bounds: Bounds, by: Spread): Bounds => {
  const { x, y } = typeof by === "number" ? { x: by, y: by } : by
  return { left: bounds.left - x, top: bounds.top - y, right: bounds.right + x, bottom: bounds.bottom + y }
}

const shift = (bounds: Bounds, x: number, y: number): Bounds => ({
  left: bounds.left + x,
  top: bounds.top + y,
  right: bounds.right + x,
  bottom: bounds.bottom + y,
})

/** The box around both. */
const hull = (one: Bounds, other: Bounds): Bounds => ({
  left: Math.min(one.left, other.left),
  top: Math.min(one.top, other.top),
  right: Math.max(one.right, other.right),
  bottom: Math.max(one.bottom, other.bottom),
})

/** Where two boxes overlap, or nothing when they only touch or are apart. */
const meet = (one: Bounds, other: Bounds): Bounds | undefined => {
  const met = {
    left: Math.max(one.left, other.left),
    top: Math.max(one.top, other.top),
    right: Math.min(one.right, other.right),
    bottom: Math.min(one.bottom, other.bottom),
  }
  return met.left < met.right && met.top < met.bottom ? met : undefined
}

// Sight: where a node lands in the frame, and whether it can show there. A frame draws only what
// can change one of its pixels.

/** Where a node's drawing lands in the frame, and where it can still show. */
interface Sight {
  /** From the coordinates the node is drawn in to the frame's pixels. */
  readonly toFrame: Affine
  /**
   * The frame's pixels the node's drawing can still change: the frame, grown by the blurs and
   * shadows around the node, which spread what's beside the frame into it, and cut by its clips.
   */
  readonly view: Bounds
}

/**
 * How far a stroke can reach past its path: half its width, out to a miter's tip at its limit (SVG's
 * default is 4), or a square cap's corner.
 */
const strokeReach = (stroke: Drawn.Stroke | undefined) => {
  if (stroke === undefined) return 0
  const mitered = stroke.join === undefined || stroke.join === "miter"
  return (stroke.width / 2) * Math.max(Math.SQRT2, mitered ? (stroke.miterLimit ?? 4) : 1)
}

/** A node drawn: its markup, and the box it covers, in the frame's pixels. */
interface Drawn {
  readonly svg: string
  readonly box: Bounds
}

/** A shape with neither a fill nor a stroke: it paints nothing, nor casts a shadow. */
const unpainted = ({ fill, stroke }: Drawn.ShapeStyle) => fill === undefined && stroke === undefined

/** Where a leaf lands in the frame, if it can show there: it isn't faded out and its ink meets the view. */
const visible = ({ sight }: Context, ink: Bounds | undefined, opacity: number | undefined): Bounds | undefined => {
  if (opacity === 0 || ink === undefined) return undefined
  const box = through(ink, sight.toFrame)
  return meet(box, sight.view) === undefined ? undefined : box
}

const drawnLeaf = (svg: string, box: Bounds): Drawn => ({ svg, box })

/**
 * The box a group's children cover in its own coordinates, where layout put them, inside its
 * clip: each child's box as `measure` takes it, `boundsOf` unless said otherwise.
 */
const contentOf = (
  group: Drawn.Group,
  fonts: Metrics.Fonts,
  measure: (node: Drawn.Node, fonts: Metrics.Fonts) => Bounds | undefined = boundsOf,
): Bounds | undefined => {
  const inner = union([
    group.backdrop === undefined ? undefined : measure(group.backdrop, fonts),
    ...group.children.map((child) => measure(child, fonts)),
  ])
  const { clip } = group
  return inner === undefined || clip === undefined || isClipPath(clip)
    ? inner
    : {
        left: Math.max(inner.left, clip.x),
        top: Math.max(inner.top, clip.y),
        right: Math.min(inner.right, clip.x + clip.width),
        bottom: Math.min(inner.bottom, clip.y + clip.height),
      }
}

/**
 * The box a node covers in its parent's coordinates, where layout placed it.
 *
 * @category rendering
 */
export const boundsOf = (node: Drawn.Node, fonts: Metrics.Fonts): Bounds | undefined => {
  switch (node._tag) {
    case "Rect":
    case "Image":
    case "Video":
    case "Pixels": {
      const { x, y, width, height } = node
      return { left: x, top: y, right: x + width, bottom: y + height }
    }
    case "Ellipse": {
      const { cx, cy, rx, ry } = node
      return { left: cx - rx, top: cy - ry, right: cx + rx, bottom: cy + ry }
    }
    case "Path":
      return pathBounds(node.d)
    case "TextPath": {
      if (node.fontSize === 0) return undefined
      const { x, y, fontSize, path } = node
      const curve = pathBounds(path.d)
      // The curve's box, grown by a line on every side: the glyphs stand on it and lean out of it.
      return curve === undefined ? undefined : grow(shift(curve, x, y), fontSize)
    }
    case "Text": {
      if (node.fontSize === 0) return undefined
      return textBounds(node, layoutText(node, fonts))
    }
    case "Group": {
      const content = contentOf(node, fonts)
      return content === undefined ? undefined : through(content, affineOf(node))
    }
  }
}

/** Whether a node is faded out: it shows nothing, nor does anything it holds. */
const fadedOut = (node: Drawn.Node) => node.opacity === 0

/**
 * The box of what a node draws in its parent's coordinates, as `boundsOf` measures it, a line's
 * with no area, but without what shows nothing: what's faded out, a shape with neither fill nor
 * stroke, what its group's mask lets nothing of through. That still takes its place in a row.
 */
const shownOf = (node: Drawn.Node, fonts: Metrics.Fonts): Bounds | undefined => {
  if (fadedOut(node)) return undefined
  if (node._tag === "Group") {
    // Scaled to nothing, as a render leaves it out, it shows nothing.
    if (invert(affineOf(node)) === undefined) return undefined
    const content = throughMask(node, contentOf(node, fonts, shownOf), fonts)
    return content === undefined ? undefined : through(content, affineOf(node))
  }
  return (node._tag === "Rect" || node._tag === "Ellipse" || node._tag === "Path") && unpainted(node)
    ? undefined
    : boundsOf(node, fonts)
}

/** Where two boxes meet, an edge or a corner included: a line's box has no area. */
const touch = (one: Bounds, other: Bounds): Bounds | undefined => {
  const met = {
    left: Math.max(one.left, other.left),
    top: Math.max(one.top, other.top),
    right: Math.min(one.right, other.right),
    bottom: Math.min(one.bottom, other.bottom),
  }
  return met.left <= met.right && met.top <= met.bottom ? met : undefined
}

/**
 * What a group's children cover that its clip and its mask let through, in the group's coordinates,
 * where both are drawn: `contentOf` cuts it by a rectangle's clip already, this by a path's box, and
 * by what its mask paints, nothing through a mask that paints nothing.
 */
const throughMask = (group: Drawn.Group, content: Bounds | undefined, fonts: Metrics.Fonts) => {
  const { clip } = group
  const path = clip !== undefined && isClipPath(clip) ? pathBounds(clip.d) : undefined
  const clipped =
    content === undefined || clip === undefined || !isClipPath(clip)
      ? content
      : path === undefined
        ? undefined
        : touch(content, path)
  if (clipped === undefined || group.mask === undefined) return clipped
  const mask = union(group.mask.map((node) => paintedOf(node, fonts)))
  return mask === undefined ? undefined : touch(clipped, mask)
}

/**
 * The box of what a node may paint in its parent's coordinates, as a render culls it: what `shownOf`
 * measures, grown by its strokes, by what its glyphs and badges reach past their metrics, and by a
 * group's blur and shadow, and nothing for a shape with neither fill nor stroke.
 */
const paintedOf = (node: Drawn.Node, fonts: Metrics.Fonts): Bounds | undefined => {
  if (fadedOut(node)) return undefined
  switch (node._tag) {
    case "Group": {
      if (invert(affineOf(node)) === undefined) return undefined
      const content = throughMask(node, contentOf(node, fonts, paintedOf), fonts)
      if (content === undefined) return undefined
      // Its blur spreads it by three deviations, and its shadow casts it by its offset and spreads
      // that by three of its own, as `drawGroup` measures them, here in its own coordinates.
      const { blur = 0, shadow } = node
      const blurred = grow(content, 3 * Math.max(0, blur))
      const filtered =
        shadow === undefined
          ? blurred
          : hull(blurred, grow(shift(blurred, shadow.x, shadow.y), 3 * Math.max(0, shadow.blur)))
      return through(filtered, affineOf(node))
    }
    // A rectangle's corners and an ellipse's curve take a stroke no further than half its width,
    // whatever its joins: only a path's sharp turns can reach to its miter limit.
    case "Rect":
    case "Ellipse": {
      const bounds = unpainted(node) ? undefined : boundsOf(node, fonts)
      const reach = node.stroke === undefined ? 0 : node.stroke.width / 2
      return bounds === undefined ? undefined : grow(bounds, reach)
    }
    case "Path": {
      const bounds = unpainted(node) ? undefined : boundsOf(node, fonts)
      return bounds === undefined ? undefined : grow(bounds, strokeReach(node.stroke))
    }
    case "TextPath": {
      const bounds = boundsOf(node, fonts)
      return bounds === undefined ? undefined : grow(bounds, strokeReach(node.stroke))
    }
    case "Text": {
      if (node.fontSize === 0) return undefined
      return grow(textBounds(node, layoutText(node, fonts)), textReach(node, fonts))
    }
    default:
      return boundsOf(node, fonts)
  }
}

/** A blur's standard deviation along the frame's axes, as SVG writes it: one number when they match. */
const deviation = ({ x, y }: { readonly x: number; readonly y: number }) => (x === y ? `${x}` : `${x} ${y}`)

/**
 * How a group's blur and shadow spread what it draws, measured on the frame's pixels: `outward`, where
 * what's drawn in a box can show once filtered, and `inward`, where what's drawn can still show in a
 * box.
 */
const filtersOf = (node: Drawn.Group, inside: Affine) => {
  // Filters work on the frame's pixels, so their blurs and shadows are measured there: a length
  // along each of the frame's axes is this many pixels once drawn, and a shadow's offset goes
  // through the map. Exact under any scale and turn that keeps both axes alike; under a skew or an
  // uneven scale that is turned, the blur stays square to the frame.
  const { a, b, c, d } = inside
  const { blur, shadow } = node
  const along = (length: number) => ({ x: length * Math.hypot(a, c), y: length * Math.hypot(b, d) })
  const blurred = blur !== undefined && blur > 0 ? along(blur) : undefined
  const cast =
    shadow === undefined
      ? undefined
      : { x: a * shadow.x + c * shadow.y, y: b * shadow.x + d * shadow.y, deviation: along(shadow.blur) }
  // A blur spreads what's drawn by three of its deviations, past which it adds less than a level to
  // any channel, and a shadow casts it by its offset and spreads it by three of its own: the blur
  // after the colors, and the shadow last.
  const spread = { x: 3 * (blurred?.x ?? 0), y: 3 * (blurred?.y ?? 0) }
  const castSpread = { x: 3 * (cast?.deviation.x ?? 0), y: 3 * (cast?.deviation.y ?? 0) }
  /** Where what's drawn in a box can show once filtered. */
  const outward = (box: Bounds) => {
    const spreadOut = grow(box, spread)
    return cast === undefined ? spreadOut : hull(spreadOut, grow(shift(spreadOut, cast.x, cast.y), castSpread))
  }
  /** Where what's drawn can still show in a box once filtered. */
  const inward = (box: Bounds) => {
    const spreadIn = grow(box, spread)
    return cast === undefined
      ? spreadIn
      : hull(spreadIn, grow(shift(box, -cast.x, -cast.y), { x: spread.x + castSpread.x, y: spread.y + castSpread.y }))
  }
  return { blurred, cast, outward, inward }
}

const drawGroup = Effect.fnUntraced(function* (
  node: Drawn.Group,
  context: Context,
): Effect.fn.Return<Drawn | undefined, DrawError> {
  const { translate, transform, opacity, clip, shadow, blend, color, mask, children } = node
  const { output, sight } = context
  // Faded out, or scaled to nothing, a group shows nothing.
  if (opacity === 0) return undefined
  const inside = compose(sight.toFrame, affineOf(node))
  const back = invert(inside)
  if (back === undefined) return undefined

  const { blurred, cast, outward, inward } = filtersOf(node, inside)
  // The clip cuts what's drawn before the filter spreads it; a group clipped out of view shows nothing.
  const clipBox =
    clip === undefined
      ? undefined
      : isClipPath(clip)
        ? pathBounds(clip.d)
        : { left: clip.x, top: clip.y, right: clip.x + clip.width, bottom: clip.y + clip.height }
  if (clip !== undefined && clipBox === undefined) return undefined
  const reached = inward(sight.view)
  const view = clipBox === undefined ? reached : meet(reached, through(clipBox, inside))
  if (view === undefined) return undefined

  const masks =
    mask === undefined
      ? undefined
      : (yield* Effect.forEach(mask, (child, index) =>
          draw(child, { ...context, path: maskPath(context.path, index), sight: { toFrame: inside, view } }),
        )).filter((drawn) => drawn !== undefined)
  // A mask with nothing in view lets nothing through, so what it covers isn't drawn, nor needs a
  // font, as `Svg.layout` and `corte check` pass it by.
  if (masks !== undefined && masks.length === 0) return undefined

  // A layer drawn to pixels shows them instead of its children; everything else about the group
  // applies to them as it would to the children.
  const layer = context.layers.get(context.path)
  // Drawn in the order layout says, by `zIndex`, each at the path of its place in the view.
  const placed = layer !== undefined ? [] : (node.order ?? children.map((_, index) => index))
  const drawnChildren =
    layer !== undefined
      ? [
          drawnLeaf(
            output === undefined ? "" : drawLayer(layer),
            through(
              { left: layer.x, top: layer.y, right: layer.x + layer.width, bottom: layer.y + layer.height },
              inside,
            ),
          ),
        ]
      : yield* Effect.forEach(placed, (index) => {
          const child = children[index]
          return child === undefined
            ? Effect.undefined
            : draw(child, { ...context, path: childPath(node, context.path, index), sight: { toFrame: inside, view } })
        })
  // Its box goes behind its children, and is the group's own, at its path.
  const backdrop = layer === undefined ? node.backdrop : undefined
  const behind =
    backdrop === undefined ? undefined : yield* draw(backdrop, { ...context, sight: { toFrame: inside, view } })
  const contents = [behind, ...drawnChildren].filter((drawn) => drawn !== undefined)
  const [first, ...rest] = contents
  // Nothing left to show: the group draws nothing.
  if (first === undefined) return undefined
  const content = rest.reduce((box, { box: next }) => hull(box, next), first.box)

  const { saturate = 1, hueRotate = 0, brightness = 1, contrast = 1 } = color ?? {}
  const filtered =
    saturate !== 1 ||
    hueRotate !== 0 ||
    brightness !== 1 ||
    contrast !== 1 ||
    blurred !== undefined ||
    cast !== undefined
  const shown = meet(content, view)
  if (shown === undefined) return undefined
  const region = filtered ? meet(outward(shown), reached) : undefined
  if (filtered && region === undefined) return undefined
  const box = region ?? through(through(content, back), inside)
  if (output === undefined) return drawnLeaf("", box)
  const { defs } = output
  const operations: Array<string> = []
  const shift = shifted(translate)
  if (shift !== undefined) operations.push(shift)
  if (transform !== undefined) operations.push(...transformOf(transform).operations)
  const effects: Array<string> = []
  // Colors first, as CSS filters do, so the blur and the shadow take the adjusted colors.
  if (saturate !== 1) {
    effects.push(`<feColorMatrix type="saturate" values="${saturate}"/>`)
  }
  if (hueRotate !== 0) {
    effects.push(`<feColorMatrix type="hueRotate" values="${hueRotate}"/>`)
  }
  if (brightness !== 1 || contrast !== 1) {
    // Brightness scales each channel; contrast then scales it around the middle gray.
    const slope = brightness * contrast
    const intercept = 0.5 - 0.5 * contrast
    effects.push(
      `<feComponentTransfer>${["R", "G", "B"]
        .map((channel) => `<feFunc${channel} type="linear" slope="${slope}" intercept="${intercept}"/>`)
        .join("")}</feComponentTransfer>`,
    )
  }
  if (blurred !== undefined) effects.push(`<feGaussianBlur stdDeviation="${deviation(blurred)}"/>`)
  if (shadow !== undefined && cast !== undefined) {
    effects.push(
      `<feDropShadow dx="${cast.x}" dy="${cast.y}" stdDeviation="${deviation(cast.deviation)}" ` +
        `flood-color="${shadow.color}" flood-opacity="${shadow.opacity ?? 1}"/>`,
    )
  }

  // A group is written in its own coordinates, as SVG has it, unless it filters. It's then written in
  // the frame's coordinates: it undoes the transforms around it, and draws its children through all
  // of them, so a filter works on the frame's pixels.
  const inFrame = region !== undefined
  const look = [
    opacity === undefined ? "" : ` opacity="${opacity}"`,
    blend === undefined || blend === "normal" ? "" : ` style="mix-blend-mode:${blend}"`,
  ].join("")
  // From the group's own coordinates to the frame's, as the transforms around it and its own write it.
  const forward = [...(isIdentity(sight.toFrame) ? [] : [matrix(sight.toFrame)]), ...operations].join(" ")
  const within = (svg: string) => (inFrame && forward !== "" ? `<g transform="${forward}">${svg}</g>` : svg)
  // The clip and the mask live in the group's own coordinates, so they apply inside its transforms.
  let inner = within(contents.map(({ svg }) => svg).join(""))
  if (clip !== undefined) {
    const framing = inFrame && forward !== "" ? ` transform="${forward}"` : ""
    const reference = define(defs, "c", (id) =>
      isClipPath(clip)
        ? `<clipPath id="${id}"><path d="${escapeXml(clip.d)}"${framing}/></clipPath>`
        : `<clipPath id="${id}"><rect x="${clip.x}" y="${clip.y}" width="${clip.width}" height="${clip.height}" rx="${clip.radius ?? clip.radiusY ?? 0}"${clip.radiusY === undefined ? "" : ` ry="${clip.radiusY}"`}${framing}/></clipPath>`,
    )
    inner = `<g clip-path="${reference}">${inner}</g>`
  }
  if (masks !== undefined) {
    const reference = define(
      defs,
      "m",
      (id) =>
        `<mask id="${id}" mask-type="alpha" maskUnits="userSpaceOnUse" ` +
        `x="-100000" y="-100000" width="200000" height="200000">${within(masks.map(({ svg }) => svg).join(""))}</mask>`,
    )
    inner = `<g mask="${reference}">${inner}</g>`
  }
  if (region === undefined) {
    // In its own coordinates, its box is square to its axes, and turns with it.
    return drawnLeaf(
      `<g${operations.length === 0 ? "" : ` transform="${operations.join(" ")}"`}${look}>${inner}</g>`,
      box,
    )
  }
  // A filter's region is a box of the frame, so a region in the group's own units, turned and grown
  // with it, can't cut what's inside short.
  const reference = define(
    defs,
    "f",
    (id) =>
      `<filter id="${id}" filterUnits="userSpaceOnUse" x="${region.left}" y="${region.top}" ` +
      `width="${region.right - region.left}" height="${region.bottom - region.top}" color-interpolation-filters="sRGB">` +
      `${effects.join("")}</filter>`,
  )
  inner = `<g filter="${reference}"${look}>${inner}</g>`
  // What undoes the transforms around the group: its own, after what undoes them all.
  return drawnLeaf(
    isIdentity(sight.toFrame) ? inner : `<g${transformTo(compose(affineOf(node), back))}>${inner}</g>`,
    region,
  )
})

// SVG's default, `contain`, letterboxes the picture inside the box; `cover` fills it and crops.
const aspect = {
  contain: "",
  cover: ` preserveAspectRatio="xMidYMid slice"`,
  fill: ` preserveAspectRatio="none"`,
} as const
// Skia reads `optimizeSpeed` as nearest-neighbor sampling.
const sampled = { smooth: "", pixelated: ` image-rendering="optimizeSpeed"` } as const

const drawLayer = ({ href, x, y, width, height, sampling, opacity }: Layer) =>
  `<image x="${x}" y="${y}" width="${width}" height="${height}"${aspect.fill}${sampled[sampling]}` +
  `${opacity === undefined ? "" : ` opacity="${opacity}"`} xlink:href="${href}"/>`

// An SVG image, drawn inline as vectors at any size, `fit` in its box as a picture's is: an `<svg>`
// of its own, which clips it to its viewport.
const drawInline = (
  { width: naturalWidth, height: naturalHeight, markup }: Inline,
  { x, y, width, height, opacity, fit }: Drawn.Image | Drawn.Video,
  context: Context,
): Drawn | undefined => {
  if (width === 0 || height === 0) return undefined
  const seen = visible(context, { left: x, top: y, right: x + width, bottom: y + height }, opacity)
  if (seen === undefined) return undefined
  const svg =
    `<svg x="${x}" y="${y}" width="${width}" height="${height}" viewBox="0 0 ${naturalWidth} ${naturalHeight}"` +
    `${aspect[fit ?? "contain"]}>${markup}</svg>`
  return drawnLeaf(opacity === undefined ? svg : `<g opacity="${opacity}">${svg}</g>`, seen)
}

const draw = Effect.fnUntraced(function* (
  node: Drawn.Node,
  context: Context,
): Effect.fn.Return<Drawn | undefined, DrawError> {
  const { output, path } = context
  // Each leaf is drawn only where it can show: not faded out, not empty, painted, and with its ink,
  // stroke included, in view.
  switch (node._tag) {
    case "Group":
      return yield* drawGroup(node, context)
    case "Rect": {
      const { x, y, width, height, radius, radiusY, stroke, opacity } = node
      if (width === 0 || height === 0 || unpainted(node)) return undefined
      const seen = visible(
        context,
        grow({ left: x, top: y, right: x + width, bottom: y + height }, strokeReach(stroke)),
        opacity,
      )
      if (seen === undefined) return undefined
      if (output === undefined) return drawnLeaf("", seen)
      const corners = ` rx="${radius ?? radiusY ?? 0}"${radiusY === undefined ? "" : ` ry="${radiusY}"`}`
      return drawnLeaf(
        `<rect x="${x}" y="${y}" width="${width}" height="${height}"${corners}${shape(node, output.defs)}/>`,
        seen,
      )
    }
    case "Ellipse": {
      const { cx, cy, rx, ry, stroke, opacity } = node
      if (rx === 0 || ry === 0 || unpainted(node)) return undefined
      const seen = visible(
        context,
        grow({ left: cx - rx, top: cy - ry, right: cx + rx, bottom: cy + ry }, strokeReach(stroke)),
        opacity,
      )
      if (seen === undefined) return undefined
      return drawnLeaf(
        output === undefined ? "" : `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"${shape(node, output.defs)}/>`,
        seen,
      )
    }
    case "Path": {
      const { d, fillRule, stroke, opacity } = node
      if (unpainted(node)) return undefined
      const bounds = pathBounds(d)
      const seen = visible(context, bounds === undefined ? undefined : grow(bounds, strokeReach(stroke)), opacity)
      if (seen === undefined) return undefined
      if (output === undefined) return drawnLeaf("", seen)
      const rule = fillRule === undefined ? "" : ` fill-rule="${fillRule}"`
      return drawnLeaf(`<path d="${escapeXml(d)}"${rule}${shape(node, output.defs)}/>`, seen)
    }
    case "Text":
      return yield* drawText(node, context)
    case "TextPath":
      return yield* drawTextAlong(node, context)
    case "Image":
    case "Video": {
      const { asset, x, y, width, height, opacity, fit, sampling } = node
      const href = node._tag === "Image" ? output?.hrefs.image(asset) : output?.hrefs.video(asset, node.time)
      if (output !== undefined && href === undefined) {
        return yield* new MissingAsset({ kind: node._tag === "Image" ? "image" : "video", key: asset })
      }
      if (typeof href === "object") return drawInline(href, node, context)
      if (width === 0 || height === 0) return undefined
      const seen = visible(context, { left: x, top: y, right: x + width, bottom: y + height }, opacity)
      if (seen === undefined) return undefined
      if (href === undefined) return drawnLeaf("", seen)
      return drawnLeaf(
        `<image x="${x}" y="${y}" width="${width}" height="${height}"${aspect[fit ?? "contain"]}` +
          `${sampled[sampling ?? "smooth"]}${opacity === undefined ? "" : ` opacity="${opacity}"`} xlink:href="${href}"/>`,
        seen,
      )
    }
    case "Pixels": {
      // Drawn by its source in `resolveLayers`; a rasterizer that doesn't resolve them shows nothing.
      const drawn = context.layers.get(path)
      if (drawn === undefined) return undefined
      const seen = visible(
        context,
        { left: drawn.x, top: drawn.y, right: drawn.x + drawn.width, bottom: drawn.y + drawn.height },
        drawn.opacity,
      )
      return seen === undefined ? undefined : drawnLeaf(output === undefined ? "" : drawLayer(drawn), seen)
    }
  }
})

/**
 * A node as a frame lays it out, for an agent to check what it can't see: where it lands, in the
 * frame's pixels; for text in lines, the size it's drawn at once fitted, and whether its words fit
 * its width there; for what its group placed past the group's box, that box, where the clips
 * around it let that show: what's faded out doesn't.
 *
 * @category rendering
 */
export interface Laid {
  /**
   * Where it is in the frame's tree, as errors name it: `r.0.2` is the third child of the root's
   * first, `r.0~1` the second node of its mask, and `r.3:0.1` the second thing the first texture
   * of the pixels node `r.3` draws.
   */
  readonly node: string
  /** What it is: its tag in the scene IR, `Group`, `Text`, `Image`, and so on. */
  readonly kind: Drawn.Node["_tag"]
  /**
   * What it covers, in the frame's pixels, inside the clips around it; nothing for what draws
   * nothing. In a texture, in the texture's pixels.
   */
  readonly box: Bounds | undefined
  /**
   * For text: what it says, the size it's drawn at once fitted, whether each of its words fits the
   * width it's wrapped at (lines taller than its box are layout's to say), the box its lines cover, cut by the same clips and
   * whole, where they are whatever cuts them, and the characters its fonts lack, when it has any.
   * Text along a curve has no lines to fit: only what it says, its size and the characters its font
   * lacks.
   */
  readonly text?: {
    readonly text: string
    readonly fontSize: number
    readonly fits: boolean
    readonly lines: Bounds | undefined
    readonly whole: Bounds | undefined
    readonly missing?: ReadonlyArray<string>
    /** It names no font and the film declares none, so it can't be drawn. */
    readonly fontless?: true
  }
  /**
   * Where layout put it, in the frame's pixels: its box before its own `translate` and
   * `transform`, which move what's drawn and nothing else. In a texture, in the texture's pixels.
   */
  readonly place?: Bounds
  /**
   * For a node whose drawing runs past its group's box, or past its own when its room held it
   * smaller than its content, that box, in the frame's pixels: what it runs past.
   */
  readonly overflows?: Bounds
  /** For an image or a video, the asset it draws. */
  readonly asset?: Drawn.AssetId
  /**
   * For an image or a video, where its picture lands, so a point of it can be found on the frame:
   * the box it fills in its own coordinates, how it fills it, `contain` (centered whole), `cover`
   * (centered, cropped to the box) or `fill` (stretched), and the map from those coordinates to the
   * frame's pixels, as SVG writes one, `x' = a x + c y + e`, `y' = b x + d y + f`; for a video, the
   * time it shows, in seconds into the video. In a texture, to the texture's pixels.
   */
  readonly picture?: {
    readonly box: Bounds
    readonly fit: Scene.Fit
    readonly transform: Affine
    readonly time?: number
  }
  /**
   * For what a texture draws, the pixels node it's an input of, the texture's name and its size: a
   * source draws it on the frame as it likes, so its boxes are in the texture's pixels.
   */
  readonly texture?: { readonly node: string; readonly name: string; readonly width: number; readonly height: number }
  /**
   * The view instances it starts, outermost first: each view's name, and what tells its instance
   * apart from another of the same view, the path of the range Effect UI wraps it in where its
   * nodes sit, or this node's. An instance of several nodes is each of them. Nothing for what a
   * frame built by hand holds.
   */
  readonly views?: ReadonlyArray<{ readonly name: string; readonly instance: string }>
  /**
   * For a node that starts a view instance, what it paints, in the frame's pixels: its box with
   * its strokes, blur and shadows, which its box leaves out.
   */
  readonly painted?: Bounds
}

/**
 * What a group lets show, given where it is (`inside`, from its own coordinates to the frame's
 * pixels) and what the groups above let show (`seen`, in the frame's pixels): what it holds, cut by
 * its clip and its mask, and its mask, cut by its clip. Nothing when it shows nothing: scaled to
 * nothing, clipped away whole, or under a mask that paints nothing there. `layout` and `layersIn`
 * both pass by what this says shows nothing, so a frame draws what `corte check` read of it.
 */
const sightOf = (node: Drawn.Group, inside: Affine, seen: Bounds | undefined, fonts: Metrics.Fonts) => {
  // Scaled to nothing, as a render leaves it out, it shows nothing, nor does anything it holds.
  const back = invert(inside)
  if (back === undefined) return undefined
  const { clip } = node
  const clipped =
    clip === undefined
      ? undefined
      : isClipPath(clip)
        ? pathBounds(clip.d)
        : { left: clip.x, top: clip.y, right: clip.x + clip.width, bottom: clip.y + clip.height }
  // Its blur and shadow bring what it draws past the groups above into view, as a render draws it:
  // by half a pixel more.
  const { blurred, cast, inward } = filtersOf(node, inside)
  const around =
    seen === undefined || (blurred === undefined && cast === undefined) ? seen : grow(inward(seen), { x: 0.5, y: 0.5 })
  const within = (region: Bounds | undefined) =>
    region === undefined
      ? around
      : around === undefined
        ? through(region, inside)
        : meet(through(region, inside), around)
  // Clipped away whole, it shows nothing.
  if (clipped !== undefined && within(clipped) === undefined) return undefined
  // What it shows, in its own coordinates: what its clip and its mask both let through, as a render
  // draws it. A mask that paints nothing there, empty or faded out, lets nothing through; its
  // strokes paint too, past its shapes.
  const painted = node.mask === undefined ? undefined : union(node.mask.map((child) => paintedOf(child, fonts)))
  if (node.mask !== undefined && painted === undefined) return undefined
  const region = clipped === undefined ? painted : painted === undefined ? clipped : meet(clipped, painted)
  if ((clipped !== undefined || painted !== undefined) && region === undefined) return undefined
  const children = within(region)
  if (region !== undefined && children === undefined) return undefined
  // A mask is drawn in the group's coordinates, cut by the clip, not by itself.
  return { back, region, children, mask: within(clipped) }
}

/**
 * Where each node of a frame lands once it's laid out and its text is fitted, in the
 * frame's pixels, root first and a group's mask after what it holds, cut by the clips around it:
 * what `corte inspect --json` prints as `layout`. What a fade or a clip hides whole is left out.
 * What a pixels node's textures draw follows the node, in each texture's pixels.
 *
 * @category rendering
 */
// What a group does to what it holds as it draws it: cuts it to its clip and its mask, then blurs it
// and casts its shadow, all in its own coordinates, which `inside` maps to the frame's.
interface Filter {
  readonly inside: Affine
  readonly region: Bounds | undefined
  readonly blur: number
  readonly shadow: Drawn.Group["shadow"]
}

// Where a box in the frame's pixels shows once the groups around it draw it, innermost first, as
// `drawGroup` does and `paintedOf` measures a group's own: cut, then spread. Nothing for what the
// cuts leave nothing of.
const spread = (box: Bounds, filters: ReadonlyArray<Filter>): Bounds | undefined =>
  filters.reduceRight<Bounds | undefined>((reach, { inside, region, blur, shadow }) => {
    const back = invert(inside)
    if (reach === undefined || back === undefined) return undefined
    const own = through(reach, back)
    const cut = region === undefined ? own : touch(own, region)
    if (cut === undefined) return undefined
    const blurred = grow(cut, 3 * Math.max(0, blur))
    const filtered =
      shadow === undefined
        ? blurred
        : hull(blurred, grow(shift(blurred, shadow.x, shadow.y), 3 * Math.max(0, shadow.blur)))
    return through(filtered, inside)
  }, box)

export const layout = (scene: Scene.Frame, fonts: Metrics.Fonts, sizes: Layout.Sizes): ReadonlyArray<Laid> => {
  const laid = Layout.lay(scene, fonts, sizes)
  const found: Array<Laid> = []
  const shows = new Map<string, Bounds>()
  const holds = new Map<string, Bounds>()
  // `seen`: where the groups above clip what they hold to, in the frame's pixels.
  const visit = (
    node: Drawn.Node,
    path: string,
    outside: Affine,
    seen: Bounds | undefined,
    texture: Laid["texture"],
    // The blurs and shadows of the groups around it, outermost first, each in its group's
    // coordinates: they spread what it paints.
    filters: ReadonlyArray<Filter>,
    // Its group's coordinates, in the frame's, where layout placed it: outside the group that's its
    // own effects, which `outside` has gone through.
    group: Affine = outside,
  ): void => {
    if (fadedOut(node)) return
    // A group that's its child's effects is that child, at its path: what it moves, the child shows.
    if (node._tag === "Group" && node.same === true) {
      const [only] = node.children
      if (only === undefined) return
      const inside = compose(outside, affineOf(node))
      const sight = sightOf(node, inside, seen, fonts)
      if (sight === undefined) return
      const { blur = 0, shadow } = node
      const within =
        sight.region !== undefined || blur > 0 || shadow !== undefined
          ? [...filters, { inside, region: sight.region, blur, shadow }]
          : filters
      visit(only, path, inside, sight.children, texture, within, group)
      return
    }
    const source = laid.sources.get(node)
    // What it shows, for what its group placed past it: not what's faded out or paints nothing.
    const showing = shownOf(node, fonts)
    const seenShowing = showing === undefined ? undefined : through(showing, outside)
    const shown = seenShowing === undefined || seen === undefined ? seenShowing : meet(seenShowing, seen)
    if (shown !== undefined) shows.set(path, shown)
    const ink = boundsOf(node, fonts)
    const drawn = ink === undefined ? undefined : through(ink, outside)
    const box = drawn === undefined || seen === undefined ? drawn : meet(drawn, seen)
    // Where layout put it, before its own `translate` and `transform`, in the frame's pixels.
    const placed = source === undefined ? undefined : laid.boxes.get(source)
    const place =
      placed === undefined
        ? undefined
        : through(
            { left: placed.x, top: placed.y, right: placed.x + placed.width, bottom: placed.y + placed.height },
            group,
          )
    // The view instances that start here, and what they paint.
    const starts = source === undefined ? [] : DrawnBy.of(source)
    // A range is shared by the nodes at its top, siblings, and by every copy of it a film places,
    // as a nest played twice: where its nodes sit in this frame tells the copies apart.
    const parent = path.replace(/[.~][^.~]*$/, "")
    const views = starts.map(({ view, range }) => ({
      name: view,
      instance: range === undefined ? path : `${parent} ${range}`,
    }))
    const paint = starts.length === 0 ? undefined : paintedOf(node, fonts)
    // Cut and spread by each group around it in turn: a clip cuts before its group's shadow casts.
    const painted = paint === undefined ? undefined : spread(through(paint, outside), filters)
    const add = (entry: Laid) => {
      const viewed = views.length === 0 ? entry : { ...entry, views, ...(painted === undefined ? {} : { painted }) }
      const at = place === undefined ? viewed : { ...viewed, place }
      found.push(texture === undefined ? at : { ...at, texture })
    }
    // Along a curve, its characters are checked as any text's; it has no lines to fit or keep in.
    if (node._tag === "TextPath") {
      const metrics = Metrics.metricsOf(fonts, node.family)
      const missing = metrics === undefined ? [] : Metrics.missing(metrics, node.text)
      const text = {
        text: node.text,
        fontSize: node.fontSize,
        fits: true,
        lines: undefined,
        whole: undefined,
        ...(missing.length === 0 ? {} : { missing }),
        ...(node.family === undefined && fonts.defaultFamily === undefined && node.fontSize > 0
          ? { fontless: true as const }
          : {}),
      }
      add({ node: path, kind: node._tag, box, text })
      return
    }
    if (node._tag === "Text") {
      const { bounds, lines: set } = layoutText(node, fonts)
      const own = through(
        { left: bounds.left, top: bounds.top, right: bounds.left + bounds.width, bottom: bounds.bottom },
        outside,
      )
      const lines = seen === undefined ? own : meet(own, seen)
      // Each run in its own font, or the text's.
      const missing = [
        ...new Set(
          (node.runs ?? [{ text: node.text }]).flatMap((run) => {
            const metrics = Metrics.metricsOf(fonts, run.family ?? node.family)
            return metrics === undefined ? [] : Metrics.missing(metrics, run.text)
          }),
        ),
      ]
      const fontless = node.family === undefined && fonts.defaultFamily === undefined && node.fontSize > 0
      const { maxWidth } = node
      const text = {
        text: node.text,
        fontSize: node.fontSize,
        fits: maxWidth === undefined || set.every(({ width }) => width <= maxWidth + 1e-6),
        lines,
        whole: own,
        ...(missing.length === 0 ? {} : { missing }),
        ...(fontless ? { fontless: true as const } : {}),
      }
      add({ node: path, kind: node._tag, box, text })
      return
    }
    if (node._tag !== "Group") {
      add({
        node: path,
        kind: node._tag,
        box,
        ...(node._tag === "Image" || node._tag === "Video"
          ? {
              asset: node.asset,
              picture: {
                box: { left: node.x, top: node.y, right: node.x + node.width, bottom: node.y + node.height },
                fit: node.fit ?? "contain",
                transform: outside,
                ...(node._tag === "Video" ? { time: node.time } : {}),
              },
            }
          : {}),
      })
      // A texture draws what it holds to pixels of its own, cut at its edges; what the clips around
      // the node hide whole shows none of them.
      if (node._tag === "Pixels" && box !== undefined) {
        node.inputs?.forEach(({ name, width, height, children }, input) => {
          // As the frame's own, its boxes aren't cut at its edges, so what runs past them shows.
          const into = { node: path, name, width, height }
          children.forEach((child, index) =>
            visit(child, `${inputPath(path, input)}.${index}`, identity, undefined, into, []),
          )
        })
      }
      return
    }
    const inside = compose(outside, affineOf(node))
    // The box it lays its children out in, where they're drawn: moved and turned with them.
    if (placed !== undefined) {
      holds.set(path, through({ left: 0, top: 0, right: placed.width, bottom: placed.height }, inside))
    }
    const sight = sightOf(node, inside, seen, fonts)
    if (sight === undefined) return
    const { region, children: shownWithin } = sight
    const { blur = 0, shadow } = node
    const within =
      region !== undefined || blur > 0 || shadow !== undefined
        ? [...filters, { inside, region, blur, shadow }]
        : filters
    // What it shows is cut by its own clip and mask too.
    add({
      node: path,
      kind: node._tag,
      box: box === undefined || shownWithin === undefined ? box : meet(box, shownWithin),
    })
    node.children.forEach((child, index) =>
      visit(child, childPath(node, path, index), inside, shownWithin, texture, within),
    )
    // A mask is drawn in the group's coordinates, cut by the clip, not by itself.
    node.mask?.forEach((child, index) => visit(child, maskPath(path, index), inside, sight.mask, texture, filters))
  }
  visit(laid.frame.root, rootPath, identity, undefined, undefined, [])
  // What layout placed past its group's box, and still shows there: a clip, a mask or a fade can
  // hide it.
  const groups = new Map(
    laid.findings.flatMap(({ kind, node, group }) =>
      kind === "overflow" && group !== undefined ? [[node, group]] : [],
    ),
  )
  if (groups.size === 0) return found
  return found.map((entry) => {
    const group = groups.get(entry.node)
    const within = group === undefined ? undefined : holds.get(group)
    const shown = shows.get(entry.node)
    return within === undefined || shown === undefined || !runsPast(shown, within)
      ? entry
      : { ...entry, overflows: within }
  })
}

/** Whether `box` runs past `within` by more than half a pixel on a side. */
const runsPast = (box: Bounds, within: Bounds) =>
  box.left < within.left - 0.5 ||
  box.top < within.top - 0.5 ||
  box.right > within.right + 0.5 ||
  box.bottom > within.bottom + 0.5

/**
 * Every video frame a scene shows, so the rasterizer can fetch them before it draws. Layers already
 * drawn to pixels show none of theirs.
 *
 * @category rendering
 */
export const videoFrames = (
  scene: Drawn.Frame,
  layers: Layers = noLayers,
): ReadonlyArray<{ readonly asset: Drawn.AssetId; readonly time: number }> => {
  const found: Array<{ readonly asset: Drawn.AssetId; readonly time: number }> = []
  const visit = (node: Drawn.Node, path: string): void => {
    if (node._tag === "Video") found.push({ asset: node.asset, time: node.time })
    if (node._tag === "Group") {
      if (!layers.has(path)) node.children.forEach((child, index) => visit(child, childPath(node, path, index)))
      node.mask?.forEach((child, index) => visit(child, maskPath(path, index)))
    }
  }
  visit(scene.root, rootPath)
  return found
}

// Layers: groups drawn to pixels of their own, which the frame then shows as images.

const hasBitmaps = (node: Drawn.Node): boolean =>
  node._tag === "Pixels" ||
  (node._tag === "Group" &&
    (node.layer !== undefined || node.children.some(hasBitmaps) || (node.mask?.some(hasBitmaps) ?? false)))

/** What a frame draws to pixels before its SVG: a layer group, or pixels from a source. */
type Placement =
  | {
      readonly kind: "layer"
      readonly node: Drawn.Group
      readonly layer: Drawn.Layer
      readonly path: string
      /** From the layer's own coordinates to the frame's pixels. */
      readonly toFrame: Affine
    }
  | {
      readonly kind: "pixels"
      readonly node: Drawn.Pixels
      readonly path: string
      /** From the coordinates the node's box is in to the frame's pixels. */
      readonly toFrame: Affine
    }

/** The layers and pixels a frame draws itself. The ones inside its layers are theirs to draw. */
const layersIn = (root: Drawn.Group, fonts: Metrics.Fonts): ReadonlyArray<Placement> => {
  const found: Array<Placement> = []
  // `seen`: what the groups above let show, in the frame's pixels. What shows nothing isn't drawn,
  // nor what it holds, as `layout` passes it by: faded out, clipped away, or under a mask that paints
  // nothing.
  const visit = (node: Drawn.Node, path: string, outside: Affine, seen: Bounds | undefined): void => {
    if (fadedOut(node)) return
    if (node._tag === "Pixels") found.push({ kind: "pixels", node, path, toFrame: outside })
    if (node._tag !== "Group") return
    const inside = compose(outside, affineOf(node))
    const sight = sightOf(node, inside, seen, fonts)
    if (sight === undefined) return
    // A layer's mask is drawn in the frame, over its pixels.
    node.mask?.forEach((child, index) => visit(child, maskPath(path, index), inside, sight.mask))
    if (node.layer !== undefined) {
      found.push({ kind: "layer", node, layer: node.layer, path, toFrame: inside })
      return
    }
    node.children.forEach((child, index) => visit(child, childPath(node, path, index), inside, sight.children))
  }
  if (hasBitmaps(root)) visit(root, rootPath, identity, undefined)
  return found
}

// Grid edges that land on a whole pixel stay there, whatever the floating point says.
const tolerance = 1e-6

/**
 * How far past a whole frame pixel a layer's grid starts, in its pixels, when its pixels are the
 * frame's: shown unturned and at their own size, they land on the frame's pixels as drawn, never
 * resampled, so a pattern of single pixels stays sharp at any position. Otherwise none.
 */
const offsetOf = ({ a, b, c, d, e, f }: Affine, resolution: number) => {
  const same = (value: number, to: number) => Math.abs(value - to) <= tolerance * Math.max(1, Math.abs(to))
  if (!(same(a, resolution) && same(d, resolution) && same(b, 0) && same(c, 0))) return { x: 0, y: 0 }
  const past = (value: number) => {
    const fraction = value - Math.floor(value)
    return fraction < tolerance || fraction > 1 - tolerance ? 0 : fraction
  }
  return { x: past(e), y: past(f) }
}

/**
 * Where a layer's pixels go: a frame at least as big as the one the layer is in, so a rasterizer
 * draws it on the surface it already has, with the layer's children on a grid of `resolution`
 * pixels a unit. The grid covers what the frame can show of the layer, and `reach` units more on
 * every side, which its filters read. It starts from the layer's own origin, or, for a layer whose
 * pixels are the frame's, from the frame pixel the origin falls in, so they land on the frame's.
 */
const planLayer = (
  { node, layer, toFrame }: Extract<Placement, { readonly kind: "layer" }>,
  { width, height }: Drawn.Viewport,
  reach: number,
) => {
  const { a, b, c, d, e, f } = toFrame
  const determinant = a * d - b * c
  // Scaled to nothing, the layer shows nothing.
  if (!(Math.abs(determinant) > 1e-12)) return undefined
  // The frame's corners in the layer's own coordinates.
  const corners = [
    [0, 0],
    [width, 0],
    [0, height],
    [width, height],
  ].map(
    ([x = 0, y = 0]) => [(d * (x - e) - c * (y - f)) / determinant, (a * (y - f) - b * (x - e)) / determinant] as const,
  )
  const shown = {
    left: Math.min(...corners.map(([x]) => x)),
    right: Math.max(...corners.map(([x]) => x)),
    top: Math.min(...corners.map(([, y]) => y)),
    bottom: Math.max(...corners.map(([, y]) => y)),
  }
  // Never finer than the frame shows the layer in any direction, and at least one pixel across.
  const finest = Math.min(layer.resolution ?? 1, stretchOf(toFrame))
  // What its filters read past the frame, as many pixels as the frame has across at most.
  const margin = Math.min(reach, Math.max(width, height) / finest)
  const left = shown.left - margin
  const right = shown.right + margin
  const top = shown.top - margin
  const bottom = shown.bottom + margin
  let resolution = Math.max(finest, 1 / Math.max(right - left, bottom - top))
  const surface = {
    width: width + 2 * Math.ceil(margin * resolution),
    height: height + 2 * Math.ceil(margin * resolution),
  }
  // In the grid's pixels, `offset` from the layer's origin.
  const grid = (share: number, offset: { readonly x: number; readonly y: number }) => ({
    x: Math.floor(left * share + offset.x + tolerance),
    y: Math.floor(top * share + offset.y + tolerance),
    columns: Math.max(
      1,
      Math.ceil(right * share + offset.x - tolerance) - Math.floor(left * share + offset.x + tolerance),
    ),
    rows: Math.max(
      1,
      Math.ceil(bottom * share + offset.y - tolerance) - Math.floor(top * share + offset.y + tolerance),
    ),
  })
  let offset = offsetOf(toFrame, resolution)
  let cells = grid(resolution, offset)
  // A turned layer can need more pixels than the frame has: it gets as many as fit.
  if (cells.columns > surface.width || cells.rows > surface.height) {
    resolution = Math.min(
      resolution,
      Math.max(1, surface.width - 1) / (right - left),
      Math.max(1, surface.height - 1) / (bottom - top),
    )
    offset = { x: 0, y: 0 }
    cells = grid(resolution, offset)
  }
  // Where the layer's origin is in its pixels.
  const origin = { x: offset.x - cells.x, y: offset.y - cells.y }
  const columns = Math.min(surface.width, cells.columns)
  const rows = Math.min(surface.height, cells.rows)
  // Its pixels hold what the group draws: its box behind its children, in their zIndex order.
  const { backdrop, children, order } = node
  return {
    frame: Drawn.Frame({
      width: surface.width,
      height: surface.height,
      root: Drawn.Group({
        translate: origin,
        transform: { scale: resolution },
        ...(backdrop === undefined ? {} : { backdrop }),
        ...(order === undefined ? {} : { order }),
        children,
      }),
    }),
    columns,
    rows,
    /** Where the layer's box is in its pixels, which its filters are measured on. */
    placement: {
      box: {
        left: origin.x,
        top: origin.y,
        width: (node.size?.width ?? 0) * resolution,
        height: (node.size?.height ?? 0) * resolution,
      },
      scale: resolution,
    },
    place: {
      x: -origin.x / resolution,
      y: -origin.y / resolution,
      width: columns / resolution,
      height: rows / resolution,
    },
  }
}

// A source never draws more pixels a side than this, however big its box is shown.
const largestCanvas = 4096

/**
 * How many pixels a source draws its box with: as many as the frame shows the box with in its
 * most stretched direction, or a `resolution` share of them. Nothing for a box out of the frame.
 */
const planPixels = (
  { node, toFrame }: Extract<Placement, { readonly kind: "pixels" }>,
  { width, height }: Drawn.Viewport,
) => {
  const { x, y, width: across, height: down, resolution = 1 } = node
  const { a, b, c, d, e, f } = toFrame
  const corners = [
    [x, y],
    [x + across, y],
    [x, y + down],
    [x + across, y + down],
  ].map(([px = 0, py = 0]) => [a * px + c * py + e, b * px + d * py + f] as const)
  const outside =
    corners.every(([cx]) => cx < 0) ||
    corners.every(([cx]) => cx > width) ||
    corners.every(([, cy]) => cy < 0) ||
    corners.every(([, cy]) => cy > height)
  const share = Math.min(resolution, stretchOf(toFrame))
  if (outside || across === 0 || down === 0 || !(share > 0)) return undefined
  const size = (length: number) => Math.min(largestCanvas, Math.max(1, Math.ceil(length * share - tolerance)))
  return { columns: size(across), rows: size(down) }
}

/** The top-left `columns` × `rows` of RGBA pixels `width` wide. */
const crop = (pixels: Uint8Array, width: number, columns: number, rows: number): Uint8Array => {
  if (columns === width) return pixels.subarray(0, columns * rows * 4)
  const cropped = new Uint8Array(columns * rows * 4)
  for (let row = 0; row < rows; row++) {
    cropped.set(pixels.subarray(row * width * 4, (row * width + columns) * 4), row * columns * 4)
  }
  return cropped
}

type LayerPlacement = Extract<Placement, { readonly kind: "layer" }>
type PixelsPlacement = Extract<Placement, { readonly kind: "pixels" }>

/** Where the node at a path in a frame drawn for a layer or an input is in the frame around it. */
type Within = (path: string) => string

/** A layer's frame: its root is the layer group itself. */
const layerWithin =
  ({ path }: LayerPlacement): Within =>
  (inner) =>
    inner.startsWith(rootPath) ? path + inner.slice(rootPath.length) : path

/** An input's frame: its root is the input, and its children are the input's. */
const inputWithin =
  ({ path }: PixelsPlacement, index: number): Within =>
  (inner) =>
    inputPath(path, index) + inner.slice(rootPath.length)

/** Text without a font in a frame drawn for a layer or an input, named where it is in the frame around it. */
const rebased =
  (within: Within) =>
  <E>(error: E | TextWithoutFontError): E | TextWithoutFontError =>
    error instanceof TextWithoutFontError
      ? new TextWithoutFontError({
          node: within(error.node),
          text: error.text,
          ...(error.frame === undefined ? {} : { frame: error.frame }),
          ...(error.unavailable === undefined ? {} : { unavailable: error.unavailable }),
        })
      : error

/**
 * How layers are resolved: `frame` draws or writes a frame whose own layers are resolved, and
 * `layer` and `pixels` make the href of a layer's picture and of a pixels node's from what it gave.
 */
interface Resolver<A, E> {
  readonly frame: (frame: Drawn.Frame, layers: Layers) => Effect.Effect<A, E>
  /** How far, in the layer's units, its filters read past what the frame shows of it. */
  readonly reach: (placement: LayerPlacement) => Effect.Effect<number, E>
  readonly layer: (
    placement: LayerPlacement,
    plan: NonNullable<ReturnType<typeof planLayer>>,
    drawn: A,
  ) => Effect.Effect<string, E>
  readonly pixels: (
    placement: PixelsPlacement,
    plan: NonNullable<ReturnType<typeof planPixels>>,
    inputs: ReadonlyArray<{ readonly input: Drawn.PixelsInput<Drawn.Node>; readonly drawn: A }>,
  ) => Effect.Effect<string, E>
}

/** A frame's layers and pixels from sources, innermost first, as a resolver draws or writes them. */
const resolveWith = <A, E>(scene: Drawn.Frame, fonts: Metrics.Fonts, resolver: Resolver<A, E>) => {
  const resolve: (frame: Drawn.Frame) => Effect.Effect<Layers, E | TextWithoutFontError> = Effect.fnUntraced(
    function* (frame) {
      const placements = layersIn(frame.root, fonts)
      if (placements.length === 0) return noLayers
      // A frame drawn for a layer or an input names text without a font in it where it is in this one.
      const inPlace = (inner: Drawn.Frame, within: Within) =>
        resolve(inner).pipe(
          Effect.flatMap((layers) => resolver.frame(inner, layers)),
          Effect.mapError(rebased(within)),
        )
      const drawn = new Map<string, Layer>()
      for (const placement of placements) {
        if (placement.kind === "pixels") {
          const { node } = placement
          const plan = planPixels(placement, frame)
          if (plan === undefined) continue
          const inputs: Array<{ readonly input: Drawn.PixelsInput<Drawn.Node>; readonly drawn: A }> = []
          for (const [index, input] of (placement.node.inputs ?? []).entries()) {
            const scene = Drawn.Frame({
              width: input.width,
              height: input.height,
              root: Drawn.Group({
                children: input.children,
                ...(input.order === undefined ? {} : { order: input.order }),
              }),
            })
            inputs.push({ input, drawn: yield* inPlace(scene, inputWithin(placement, index)) })
          }
          drawn.set(placement.path, {
            href: yield* resolver.pixels(placement, plan, inputs),
            x: node.x,
            y: node.y,
            width: node.width,
            height: node.height,
            sampling: node.sampling ?? "smooth",
            ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
          })
          continue
        }
        const plan = planLayer(placement, frame, yield* resolver.reach(placement))
        if (plan === undefined) continue
        const pixels = yield* inPlace(plan.frame, layerWithin(placement))
        drawn.set(placement.path, {
          href: yield* resolver.layer(placement, plan, pixels),
          ...plan.place,
          sampling: placement.layer.sampling ?? "smooth",
        })
      }
      return drawn
    },
  )
  return resolve(scene)
}

/** A filter's failure, saying which layer it filtered. */
const onLayer =
  (path: string) =>
  ({ source, reason }: Pixels.SourceError): Pixels.SourceError =>
    new Pixels.SourceError({ source, reason, layer: path })

// Params a frame leaves out are an empty struct; any it gives, `null` included, are given as they are.
const given = (params: Schema.Json | undefined): Schema.Json => (params === undefined ? {} : params)

// How far a layer's filters read past it, in its units: the sum of their reaches.
const reachOf = (filters: ReadonlyMap<string, Pixels.FilterDrawer>) =>
  Effect.fnUntraced(function* ({ layer, path }: LayerPlacement) {
    let reach = 0
    for (const { filter, params } of layer.filters ?? []) {
      const drawer = filters.get(filter)
      if (drawer === undefined) return yield* new MissingAsset({ kind: "filter", key: filter })
      reach += yield* drawer.reach(given(params)).pipe(Effect.mapError(onLayer(path)))
    }
    return reach
  })

/**
 * Draws a frame's layers and its pixels from sources, innermost first, for `render` to show. A
 * rasterizer passes `draw`, which draws a frame whose own layers are already drawn as straight
 * RGBA over transparency, `register`, which makes straight RGBA an image it can draw, under the
 * href it returns, and the composition's declared `sources` and its `filters`, corte's own
 * included. A frame without layers or sources costs one walk of its tree. Text without a font in a
 * layer or an input is named where it is in `scene`.
 *
 * @category rendering
 */
export const resolveLayers = <E>({
  scene,
  fonts,
  sources,
  filters,
  draw,
  register,
}: {
  readonly scene: Drawn.Frame
  readonly fonts: Metrics.Fonts
  readonly sources: ReadonlyMap<string, Pixels.Drawer>
  readonly filters: ReadonlyMap<string, Pixels.FilterDrawer>
  readonly draw: (frame: Drawn.Frame, layers: Layers) => Effect.Effect<Uint8Array, E>
  readonly register: (pixels: Pixels.Canvas) => Effect.Effect<string, E>
}): Effect.Effect<Layers, E | MissingAsset | Pixels.SourceError | TextWithoutFontError> =>
  resolveWith<Uint8Array, E | MissingAsset | Pixels.SourceError>(scene, fonts, {
    frame: draw,
    reach: reachOf(filters),
    layer: Effect.fnUntraced(function* ({ layer, path }, plan, pixels) {
      const { width, height } = plan.frame
      if (pixels.length !== width * height * 4) {
        return yield* Effect.die(
          new Error(`A layer drew ${pixels.length} bytes; a ${width}×${height} RGBA frame has ${width * height * 4}`),
        )
      }
      // Each filter draws anew what the one before drew, on the same grid.
      let drawn = { width: plan.columns, height: plan.rows, rgba: crop(pixels, width, plan.columns, plan.rows) }
      for (const { filter, params } of layer.filters ?? []) {
        const drawer = filters.get(filter)
        if (drawer === undefined) return yield* new MissingAsset({ kind: "filter", key: filter })
        const canvas = { width: drawn.width, height: drawn.height, rgba: new Uint8Array(drawn.rgba.length) }
        yield* drawer
          .fill(canvas, given(params), drawn, plan.placement)
          .pipe(
            Effect.mapError(onLayer(path)),
            Effect.withSpan(Measure.drawing.filters, { attributes: { [Measure.name]: filter } }),
          )
        drawn = canvas
      }
      return yield* register(drawn)
    }),
    pixels: Effect.fnUntraced(function* ({ node }, plan, inputs) {
      const source = sources.get(node.source)
      if (source === undefined) return yield* new MissingAsset({ kind: "source", key: node.source })
      const canvas = { width: plan.columns, height: plan.rows, rgba: new Uint8Array(plan.columns * plan.rows * 4) }
      const canvases = new Map(
        inputs.map(({ input: { name, width, height }, drawn }) => [name, { width, height, rgba: drawn }] as const),
      )
      yield* source
        .fill(canvas, given(node.params), canvases)
        .pipe(Effect.withSpan(Measure.drawing.source, { attributes: { [Measure.name]: node.source } }))
      return yield* register(canvas)
    }),
  })

/**
 * Checks whether a frame needs a default font that couldn't be loaded. Visits masks, layers and
 * inputs in drawing order so a failure names the text where rendering would encounter it.
 *
 * @category rendering
 */
export const checkTextWithoutFont = Effect.fnUntraced(function* ({
  scene,
  fonts,
  filters,
}: {
  readonly scene: Drawn.Frame
  /** The declared fonts: the keys text may name, their faces, and the metrics boxes are sized with. */
  readonly fonts: Metrics.Fonts
  /** The declared filters, corte's own included: a layer's is written as far past the frame as they read. */
  readonly filters: ReadonlyMap<string, Pixels.FilterDrawer>
}) {
  if (fonts.defaultFamily !== undefined) return
  const check = (frame: Drawn.Frame, layers: Layers) =>
    draw(frame.root, {
      fonts,
      layers,
      path: rootPath,
      sight: { toFrame: identity, view: { left: 0, top: 0, right: frame.width, bottom: frame.height } },
    }).pipe(Effect.asVoid)
  const layers = yield* resolveWith<void, DrawError | Pixels.SourceError>(scene, fonts, {
    frame: check,
    reach: reachOf(filters),
    layer: () => Effect.succeed(""),
    pixels: () => Effect.succeed(""),
  })
  yield* check(scene, layers)
})

/**
 * A scene frame as SVG: its text laid out with the declared fonts' metrics, its pictures and pixels
 * referred to as `hrefs` says, and its layers as `resolveLayers` drew them. It writes only what can
 * change one of the frame's pixels: a node faded out, empty, out of view or clipped away is left out,
 * and so is a group left with nothing to show. Filters work on the frame's pixels, so a blur or a
 * shadow under a turn or a zoom covers all it reaches; under a skew, or a turn of an uneven scale, a
 * blur stays round on the frame, where SVG would stretch it with the group.
 *
 * @category rendering
 */
export const render = Effect.fnUntraced(function* ({
  scene,
  fonts,
  hrefs,
  layers = noLayers,
}: {
  readonly scene: Drawn.Frame
  /** The declared fonts: the keys text may name, their faces, and the metrics boxes are sized with. */
  readonly fonts: Metrics.Fonts
  readonly hrefs: Hrefs
  /** The frame's layers, drawn by `resolveLayers`. Without them, a layer draws as a plain group. */
  readonly layers?: Layers
}) {
  const { width, height, root } = scene
  const fallback = fonts.defaultFamily === undefined ? undefined : yield* faceOf(fonts, fonts.defaultFamily)
  const defs: Definitions = { entries: [] }
  const frame = { left: 0, top: 0, right: width, bottom: height }
  const contents = yield* draw(root, {
    fonts,
    output: { hrefs, defs },
    layers,
    path: rootPath,
    sight: { toFrame: identity, view: frame },
  })
  const definitions = defs.entries.length === 0 ? "" : `<defs>${defs.entries.join("")}</defs>`
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" ` +
    `viewBox="0 0 ${width} ${height}"${fallback === undefined ? "" : faceAttributes(fallback)}>${definitions}${contents?.svg ?? ""}</svg>\n`
  )
})
