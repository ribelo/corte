// Layout: where every node of a frame goes, and how big it is. A pure pass from the Scene IR, which
// says what a view means, to the laid tree svg.ts draws, which says where each thing is.
//
// Constraints go down, sizes go up, and the parent places, as in Flutter, SwiftUI, Compose and
// Yoga. A parent offers each child a room, each axis bounded or not and tight or loose; the child
// sizes itself in it; the parent places it. Each node is laid out once per room: measuring a child
// and then placing it share the work, so a frame's cost grows with its nodes, not their depth.
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as DrawnBy from "../internal/drawn-by.ts"
import { FrameIndex } from "../internal/frame.ts"
import * as SvgPath from "../internal/path-data.ts"
import type * as Scene from "../scene.ts"
import type * as Metrics from "../text/metrics.ts"
import * as Drawn from "./drawn.ts"
import { layoutText } from "./text-lines.ts"

// --- Errors and findings ----------------------------------------------------------------------------

/**
 * What can't be laid out: a node asks for what its group can't give it.
 *
 * - `GrowWithoutRoom`: a `grow`, or a fill along a row's or a column's own axis, where it has no size
 *   to share.
 * - `FillWithoutRoom`: a fill, or a shape without a size, where nothing gives one.
 * - `ShareWithoutRoom`: a percentage of a group that has no size.
 * - `GridWithoutWidth`: a grid with no width to share between its columns.
 * - `AspectWithoutSize`: an `aspect` with neither side given nor a room to fit.
 *
 * @category errors
 */
export const LayoutProblem = Schema.Literals([
  "GrowWithoutRoom",
  "FillWithoutRoom",
  "ShareWithoutRoom",
  "GridWithoutWidth",
  "AspectWithoutSize",
])
export type LayoutProblem = typeof LayoutProblem.Type

/**
 * A node that can't be laid out, named the way a view reads: its view, then each node's kind,
 * index and key down to it, `Card › group[1] "row" › rect[0]`; and where it is in the frame's tree,
 * as `corte inspect` prints it. Its message says what to change. A render fails with the first
 * one, and `corte check` lists every one.
 *
 * @category errors
 */
export class FrameLayoutError extends Schema.TaggedError<FrameLayoutError>("corte/Rasterizer/FrameLayoutError")(
  "FrameLayoutError",
  {
    /** The node, from its view down: `Card › group[1] "row" › rect[0]`. */
    at: Schema.String,
    /** Where it is in the frame's tree, as `corte inspect --json` prints it: `r.0.2`. */
    node: Schema.String,
    problem: LayoutProblem,
    /** What's wrong, and what to change. */
    detail: Schema.String,
    /** The frame it happened in, once a render, a strip or `corte frame` knows it. */
    frame: Schema.optionalKey(FrameIndex),
  },
) {
  override get message(): string {
    const where = this.frame === undefined ? "" : ` in frame ${this.frame}`
    return `${this.at}${where} can't be laid out: ${this.detail}`
  }

  /** The same error, naming the frame it happened in. */
  inFrame(frame: FrameIndex): FrameLayoutError {
    return new FrameLayoutError({ at: this.at, node: this.node, problem: this.problem, detail: this.detail, frame })
  }
}

/**
 * What lays out but likely isn't meant, which `corte check` warns about: a child the layout placed
 * past a group with a size of its own, or one its room holds it to (`overflow`), text `maxLines`
 * cut (`cut`), a value its group has no use for (`ignored`), and an `aspect` its room or its sizes
 * overrule (`aspectLost`).
 *
 * @category models
 */
export const Finding = Schema.Struct({
  kind: Schema.Literals(["overflow", "cut", "ignored", "aspectLost"]),
  /** The node, from its view down, as a `FrameLayoutError` names it. */
  at: Schema.String,
  /** Where it is in the frame's tree, as `corte inspect --json` prints it: `r.0.2`. */
  node: Schema.String,
  /** What's likely not meant, and what to change. */
  detail: Schema.String,
  /** For a node whose drawing runs past a laid box, that box's node: its parent group, or itself when its room held it smaller than its content. */
  group: Schema.optionalKey(Schema.String),
})
export type Finding = typeof Finding.Type

// --- The laid frame ----------------------------------------------------------------------------------

/** A box in its parent group's coordinates, before its own `translate` and `transform`. */
export interface Box {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** The natural sizes of the pictures a frame draws, by asset: images, videos and nests. */
export type Sizes = ReadonlyMap<string, Scene.Viewport>

/** A frame laid out: the tree to draw, and what layout found on the way. */
export interface Laid {
  readonly frame: Drawn.Frame
  /** What can't be laid out, each node once. */
  readonly errors: ReadonlyArray<FrameLayoutError>
  readonly findings: ReadonlyArray<Finding>
  /** Where layout put each node of the frame, in its group's coordinates. */
  readonly boxes: WeakMap<Scene.Node, Box>
  /** The node of the frame each laid node was laid out from. */
  readonly sources: WeakMap<Drawn.Node, Scene.Node>
}

// --- Rooms ---------------------------------------------------------------------------------------

/**
 * What a parent offers along each axis: at most `width`, or exactly it when tight; none is
 * unbounded. `basis` is the group's inside, what a percentage is of.
 */
interface Room {
  readonly width: number | undefined
  readonly height: number | undefined
  readonly tightWidth: boolean
  readonly tightHeight: boolean
  readonly basisWidth: number | undefined
  readonly basisHeight: number | undefined
  /** The axis a row or a column shares out, when it offers the room to one that grows: its share is its size there. */
  readonly shared?: Axis | undefined
}

/** A node laid out in a room: its size, its baselines, and how to emit it once placed. */
interface Sized {
  readonly width: number
  readonly height: number
  /** Its first and last baselines, from its top. */
  readonly baseline?: number | undefined
  readonly lastBaseline?: number | undefined
  /** The laid node, its box's top-left at (`x`, `y`) of its parent. */
  readonly emit: (x: number, y: number) => Drawn.Node
}

/** Where a node is: as a view reads it, and in the frame's tree. */
interface Where {
  readonly at: string
  readonly node: string
}

/** Nodes laid out in a box of their own: each at its index, and the order they're painted in when it isn't theirs. */
interface Inside {
  readonly children: ReadonlyArray<Drawn.Node>
  readonly order?: ReadonlyArray<number>
}

type Axis = "width" | "height"
type Point = Scene.Point

const nothing: Sized = { width: 0, height: 0, emit: () => Drawn.Group({ children: [] }) }

const share = (point: string | undefined) => (point === "center" ? 0.5 : point === "end" ? 1 : 0)
const alongX = (align: Scene.Align | undefined) => (typeof align === "object" ? align.x : align)
const alongY = (align: Scene.Align | undefined) => (typeof align === "object" ? align.y : align)
/** Which point of it is pinned along an axis: the anchor's, or else `fallback`'s, or its start. */
const anchorOf = (anchor: Scene.Anchor | undefined, axis: "x" | "y", fallback?: Point) =>
  (anchor === undefined ? undefined : typeof anchor === "string" ? anchor : anchor[axis]) ?? fallback ?? "start"
/** The anchor's point across, if it says one. */
const anchorAlong = (anchor: Scene.Anchor | undefined): Point | undefined =>
  anchor === undefined ? undefined : typeof anchor === "string" ? anchor : anchor.x
/**
 * Text as wide as its lines, whose `textAlign` says which point of them is pinned, as SVG's
 * `text-anchor` does: its box has no room for them to move in.
 */
const hugsLines = (node: Scene.Node): node is Scene.Text => node._tag === "Text" && node.width === undefined
/** Whether it's pinned to a point (`at`, or an `anchor` on its `align`). */
const positioned = (node: Scene.Node) => node.at !== undefined || node.anchor !== undefined
/** A child's own alignment over its group's, axis by axis. */
const alignOf = (own: Scene.Align | undefined, group: Scene.Align | undefined) => {
  const x = alongX(own) ?? alongX(group)
  const y = alongY(own) ?? alongY(group)
  return { x, y }
}
const percent = (value: unknown) =>
  typeof value === "string" && value.endsWith("%") ? Number(value.slice(0, -1)) / 100 : undefined
const resolve = (coordinate: Scene.Coordinate, size: number) =>
  percent(coordinate) === undefined ? Number(coordinate) : (percent(coordinate) ?? 0) * size
const isPoint = (value: Scene.Origin | Scene.Coordinate): value is Point =>
  value === "start" || value === "center" || value === "end"
const originOf = (origin: Scene.Origin | undefined, width: number, height: number): Drawn.Point => {
  const axis = (value: Point | Scene.Coordinate, size: number) =>
    isPoint(value) ? share(value) * size : resolve(value, size)
  if (origin === undefined) return { x: width / 2, y: height / 2 }
  if (isPoint(origin)) return { x: share(origin) * width, y: share(origin) * height }
  return { x: axis(origin.x, width), y: axis(origin.y, height) }
}
/** What has no content to size it: it fills its room, as SwiftUI's shapes do. */
const isShape = (node: Scene.Node) => node._tag === "Rect" || node._tag === "Ellipse" || node._tag === "Pixels"
/** Whether it fills along an axis: said, or a shape without a size there. */
const fills = (node: Scene.Node, axis: Axis) =>
  node[axis] === "fill" || (isShape(node) && node[axis] === undefined && node.aspect === undefined)
const sides = (padding: Scene.Padding | undefined) => {
  if (padding === undefined) return { top: 0, right: 0, bottom: 0, left: 0 }
  if (typeof padding === "number") return { top: padding, right: padding, bottom: padding, left: padding }
  const { x = 0, y = 0 } = padding
  return { top: padding.top ?? y, right: padding.right ?? x, bottom: padding.bottom ?? y, left: padding.left ?? x }
}
const least = (a: number | undefined, b: number | undefined) =>
  a === undefined ? b : b === undefined ? a : Math.min(a, b)
const sum = (values: ReadonlyArray<number>) => values.reduce((total, value) => total + value, 0)
/**
 * Corners in a box `width` by `height`: one radius at most half its shorter side, as CSS's are, so
 * `radius: 999` is a pill; a radius per axis at most half that side.
 */
const radiusOf = (radius: Scene.Radius | undefined, width: number, height: number) =>
  radius === undefined
    ? {}
    : typeof radius === "number"
      ? { radius: Math.min(radius, width / 2, height / 2) }
      : { radius: Math.min(radius.x, width / 2), radiusY: Math.min(radius.y, height / 2) }

/** The level where what each wants, capped there, adds up to `room`: the shares of a crowded row. */
const waterLevel = (wants: ReadonlyArray<number>, room: number, growing = 0) => {
  // What grows claims its weight times the level: a weight of 0.001 takes next to nothing, so
  // animating a weight up from 0 moves its neighbors smoothly.
  if (growing > 0) {
    let [low, high] = [0, room / growing]
    for (let step = 0; step < 60; step++) {
      const middle = (low + high) / 2
      if (sum(wants.map((want) => Math.min(want, middle))) + growing * middle > room) high = middle
      else low = middle
    }
    return low
  }
  if (sum(wants) <= room) return Number.POSITIVE_INFINITY
  const sorted = [...wants].sort((a, b) => a - b)
  let left = room
  for (const [index, want] of sorted.entries()) {
    const level = left / (sorted.length - index)
    if (want >= level) return level
    left -= want
  }
  return Number.POSITIVE_INFINITY
}

/** A gradient in a box of `width` by `height` whose top-left is at (`x`, `y`). */
const gradientIn = (fill: Scene.Fill, x: number, y: number, width: number, height: number): Drawn.Fill => {
  if (typeof fill === "string") return fill
  const point = (position: Scene.Position) => ({
    x: x + resolve(position.x, width),
    y: y + resolve(position.y, height),
  })
  return fill._tag === "Linear"
    ? { _tag: "Linear", from: point(fill.from), to: point(fill.to), stops: fill.stops }
    : {
        _tag: "Radial",
        center: point(fill.center),
        radius: fill.radius,
        ...(fill.radiusY === undefined ? {} : { radiusY: fill.radiusY }),
        stops: fill.stops,
      }
}

const kindOf: Record<Scene.Node["_tag"], string> = {
  Group: "group",
  Rect: "rect",
  Ellipse: "ellipse",
  Path: "path",
  Text: "label",
  TextPath: "label",
  Image: "image",
  Video: "video",
  Pixels: "pixels",
}

/** How a node is named under its parent: the view it starts, or its kind, index and key. */
const named = (parent: Where, child: Scene.Node, index: number, node: string, sign = ""): Where => {
  const views = DrawnBy.of(child)
  const own = `${kindOf[child._tag]}${sign}[${index}]${child.key === undefined ? "" : ` "${child.key}"`}`
  const view = views.at(-1)?.view
  return { at: view === undefined ? `${parent.at} › ${own}` : view, node }
}

const cache = new WeakMap<Scene.Frame, WeakMap<Metrics.Fonts, WeakMap<Sizes, Laid>>>()

/**
 * Lays a frame out with the declared fonts and the natural sizes of its pictures: the tree to draw,
 * what can't be laid out, and what likely isn't meant. The same frame, fonts and sizes give the
 * same object.
 */
export const lay = (frame: Scene.Frame, fonts: Metrics.Fonts, sizes: Sizes): Laid => {
  let byFonts = cache.get(frame)
  if (byFonts === undefined) cache.set(frame, (byFonts = new WeakMap()))
  let bySizes = byFonts.get(fonts)
  if (bySizes === undefined) byFonts.set(fonts, (bySizes = new WeakMap()))
  const known = bySizes.get(sizes)
  if (known !== undefined) return known
  const laid = layFrame(frame, fonts, sizes)
  bySizes.set(sizes, laid)
  return laid
}

const layFrame = (frame: Scene.Frame, fonts: Metrics.Fonts, sizes: Sizes): Laid => {
  const errors: Array<FrameLayoutError> = []
  const findings: Array<Finding> = []
  const reported = new Set<string>()
  const boxes = new WeakMap<Scene.Node, Box>()
  const sources = new WeakMap<Drawn.Node, Scene.Node>()

  // Measuring lays a child out to learn its size, not where it goes: what's wrong then is said when
  // it's laid out for good. What a layout found is kept with it, so a cached one says it again.
  let measuring = 0
  const measure = <A>(f: () => A): A => {
    measuring++
    try {
      return f()
    } finally {
      measuring--
    }
  }
  type Said = { readonly error: FrameLayoutError } | { readonly finding: Finding }
  const found: Array<{ readonly base: number; readonly said: Array<Said> }> = [{ base: 0, said: [] }]
  const keep = (said: ReadonlyArray<Said>) => {
    const top = found.at(-1)
    if (top !== undefined && top.base === measuring) top.said.push(...said)
  }
  const report = (said: Said) => {
    if (measuring > 0) return
    const id = JSON.stringify("error" in said ? [said.error.node, said.error.detail] : said.finding)
    if (reported.has(id)) return
    reported.add(id)
    if ("error" in said) errors.push(said.error)
    else findings.push(said.finding)
  }
  const say = (said: Said) => {
    keep([said])
    report(said)
  }
  const fail = (where: Where, problem: LayoutProblem, detail: string) =>
    say({ error: new FrameLayoutError({ at: where.at, node: where.node, problem, detail }) })
  const warn = (where: Where, kind: Finding["kind"], detail: string, group?: Where) =>
    say({
      finding: { kind, at: where.at, node: where.node, detail, ...(group === undefined ? {} : { group: group.node }) },
    })

  /** A size clamped to its node's least and most. */
  const bound = (node: Scene.Node, axis: Axis, value: number) => {
    const low = axis === "width" ? node.minWidth : node.minHeight
    const high = axis === "width" ? node.maxWidth : node.maxHeight
    return Math.max(low ?? 0, Math.min(high ?? Number.POSITIVE_INFINITY, value))
  }

  /** Its size along one axis before its content: its own, a share, or its room when it fills or the room is tight. */
  const own = (node: Scene.Node, axis: Axis, room: Room, where: Where): number | undefined => {
    const extent = node[axis]
    const offer = room[axis]
    const tight = axis === "width" ? room.tightWidth : room.tightHeight
    if (room.shared === axis && offer !== undefined) return bound(node, axis, offer)
    if (typeof extent === "number") return bound(node, axis, extent)
    const fraction = percent(extent)
    if (fraction !== undefined) {
      const basis = axis === "width" ? room.basisWidth : room.basisHeight
      if (basis === undefined) {
        fail(
          where,
          "ShareWithoutRoom",
          `its ${axis} is a share of its group's, and its group has none: give the group a ${axis}, or "fill"`,
        )
        return 0
      }
      return bound(node, axis, basis * fraction)
    }
    if (fills(node, axis)) {
      if (offer === undefined) {
        fail(
          where,
          "FillWithoutRoom",
          isShape(node) && extent === undefined
            ? `a ${kindOf[node._tag]} without a ${axis} takes its group's, and its group has none: give the ${kindOf[node._tag]} a ${axis}, or its group one`
            : `it fills its ${axis}, and nothing gives it one: give it a ${axis} in pixels, or give its group a ${axis}`,
        )
        return 0
      }
      return bound(node, axis, offer)
    }
    return tight && offer !== undefined ? bound(node, axis, offer) : undefined
  }

  /** A size from what's given, keeping `aspect`; given neither, as big as the room lets it be. */
  const keepAspect = (aspect: number, width: number | undefined, height: number | undefined, room: Room) => {
    if (width !== undefined && height === undefined) return { width, height: width / aspect }
    if (height !== undefined && width === undefined) return { width: height * aspect, height }
    if (width !== undefined && height !== undefined) return { width, height }
    const scale = Math.min((room.width ?? Number.POSITIVE_INFINITY) / aspect, room.height ?? Number.POSITIVE_INFINITY)
    return scale === Number.POSITIVE_INFINITY ? undefined : { width: scale * aspect, height: scale }
  }

  /**
   * A size that keeps `aspect` from the side given, or as big as its room and its most let it be,
   * held to its least and most: held off its aspect by them, it says so when the aspect is its own.
   */
  const aspectKept = (
    node: Scene.Node,
    aspect: number,
    width: number | undefined,
    height: number | undefined,
    room: Room,
    where: Where,
  ) => {
    const kept = keepAspect(aspect, width, height, {
      ...room,
      width: least(room.width, node.maxWidth),
      height: least(room.height, node.maxHeight),
    })
    if (kept === undefined) return undefined
    const held = { width: bound(node, "width", kept.width), height: bound(node, "height", kept.height) }
    if (
      node.aspect !== undefined &&
      (Math.abs(held.width - kept.width) > 0.5 || Math.abs(held.height - kept.height) > 0.5)
    ) {
      warn(
        where,
        "aspectLost",
        `its aspect ${aspect} is lost: its least and most hold it to ${round(held.width)} by ${round(held.height)}`,
      )
    }
    return held
  }

  /**
   * A picture's or a path's natural size, `natural`, scaled down into its room and its most, or up to
   * its least, keeping its aspect; its least wins, as CSS's min wins over its max.
   */
  const naturally = (node: Scene.Node, natural: { readonly width: number; readonly height: number }, room: Room) => {
    const down = Math.min(
      1,
      (least(room.width, node.maxWidth) ?? Number.POSITIVE_INFINITY) / natural.width,
      (least(room.height, node.maxHeight) ?? Number.POSITIVE_INFINITY) / natural.height,
    )
    const scale = Math.max(down, (node.minWidth ?? 0) / natural.width, (node.minHeight ?? 0) / natural.height)
    return { width: natural.width * scale, height: natural.height * scale }
  }

  /** Its `aspect` kept or lost: lost to a tight room on both axes, or to sizes given both ways. */
  const aspectSized = (
    node: Scene.Node,
    width: number | undefined,
    height: number | undefined,
    room: Room,
    where: Where,
  ) => {
    const { aspect } = node
    if (aspect === undefined) return { width, height }
    if (width !== undefined && height !== undefined) {
      if (Math.abs(width / Math.max(height, 1e-9) - aspect) > 1e-3) {
        warn(
          where,
          "aspectLost",
          `its aspect ${aspect} is lost: it's ${round(width)} by ${round(height)}, ${room.tightWidth && room.tightHeight ? "its room's size" : "both sides given"}`,
        )
      }
      return { width, height }
    }
    const kept = aspectKept(node, aspect, width, height, room, where)
    if (kept === undefined) {
      fail(where, "AspectWithoutSize", "nothing gives it a width or a height to keep its aspect from: give it one")
      return { width: 0, height: 0 }
    }
    return kept
  }

  /**
   * The laid node with its effects: a group takes them itself; a leaf with a move, a turn, a clip
   * or a filter is wrapped in a group that's the same node, drawn at its path.
   */
  const withEffects = (
    node: Scene.Node,
    size: { readonly width: number; readonly height: number },
    leaf: (x: number, y: number) => Drawn.Node,
  ) => {
    const { translate, transform, clip, blur, shadow, blend, color } = node
    const wrapped =
      translate !== undefined ||
      transform !== undefined ||
      clip !== undefined ||
      blur !== undefined ||
      shadow !== undefined ||
      blend !== undefined ||
      color !== undefined
    return (x: number, y: number): Drawn.Node => {
      if (!wrapped) return leaf(x, y)
      const inner = leaf(0, 0)
      const wrapper = Drawn.Group({ same: true, ...effectsOf(node, size, x, y), children: [withoutOpacity(inner)] })
      return wrapper
    }
  }

  /** What a node's style does to its laid box, at (`x`, `y`), as a group writes it. */
  const effectsOf = (
    node: Scene.Node,
    { width, height }: { readonly width: number; readonly height: number },
    x: number,
    y: number,
  ) => {
    const { opacity, translate, transform, clip, blur, shadow, blend, color } = node
    const radius = node._tag === "Group" || node._tag === "Rect" ? node.radius : undefined
    const cornered = radiusOf(radius, width, height)
    return {
      translate: { x: x + (translate?.x ?? 0), y: y + (translate?.y ?? 0) },
      ...(opacity === undefined ? {} : { opacity }),
      ...(transform === undefined
        ? {}
        : "matrix" in transform
          ? { transform }
          : { transform: { ...transform, origin: originOf(transform.origin, width, height) } }),
      ...(clip === undefined
        ? {}
        : {
            clip:
              clip === "box"
                ? { x: 0, y: 0, width, height, ...cornered }
                : "d" in clip
                  ? { d: clip.d }
                  : {
                      x: resolve(clip.x, width),
                      y: resolve(clip.y, height),
                      width: resolve(clip.width, width),
                      height: resolve(clip.height, height),
                      ...(clip.radius === undefined ? {} : { radius: clip.radius }),
                    },
          }),
      ...(blur === undefined ? {} : { blur }),
      ...(shadow === undefined ? {} : { shadow }),
      ...(blend === undefined ? {} : { blend }),
      ...(color === undefined ? {} : { color }),
    }
  }

  // Each node laid out once per room: measuring and then placing don't lay a subtree out again.
  interface Remembered {
    readonly sized: Sized
    readonly said: ReadonlyArray<Said>
  }
  const laidByRoom = new WeakMap<Scene.Node, Map<string, Remembered>>()
  const lay = (node: Scene.Node, room: Room, where: Where): Sized => {
    const key = [
      room.width,
      room.height,
      room.tightWidth,
      room.tightHeight,
      room.basisWidth,
      room.basisHeight,
      room.shared,
      where.node,
      where.at,
    ].join("|")
    let byRoom = laidByRoom.get(node)
    if (byRoom === undefined) laidByRoom.set(node, (byRoom = new Map<string, Remembered>()))
    const hit = byRoom.get(key)
    if (hit !== undefined) {
      keep(hit.said)
      for (const said of hit.said) report(said)
      return remembered(node, hit.sized)
    }
    found.push({ base: measuring, said: [] })
    const sized = layOnce(node, room, where)
    const mine = found.pop()?.said ?? []
    keep(mine)
    byRoom.set(key, { sized, said: mine })
    return remembered(node, sized)
  }

  /** The node, emitted where it's placed, remembered with its box and what it was laid out from. */
  const remembered = (node: Scene.Node, sized: Sized): Sized => ({
    ...sized,
    emit: (x, y) => {
      if (measuring === 0) boxes.set(node, { x, y, width: sized.width, height: sized.height })
      const drawn = sized.emit(x, y)
      sources.set(drawn, node)
      if (drawn._tag === "Group" && drawn.same === true) {
        const [inner] = drawn.children
        if (inner !== undefined) sources.set(inner, node)
      }
      return drawn
    },
  })

  const layOnce = (node: Scene.Node, room: Room, where: Where): Sized => {
    if (node.grow !== undefined && measuring === 0) {
      // Checked by the group: only a row or a column shares what it leaves.
    }
    if (node.aspect !== undefined && (node._tag === "Text" || node._tag === "TextPath")) {
      warn(where, "ignored", "text has no aspect: its lines size it. Remove `aspect`")
    }
    switch (node._tag) {
      case "Rect":
      case "Ellipse":
      case "Pixels": {
        const sized = aspectSized(node, own(node, "width", room, where), own(node, "height", room, where), room, where)
        const width = sized.width ?? 0
        const height = sized.height ?? 0
        return {
          width,
          height,
          emit: withEffects(node, { width, height }, (x, y) => leafOf(node, x, y, width, height, where)),
        }
      }
      case "Path": {
        const outline = SvgPath.extent(node.d)
        const viewBox = node.viewBox
        const natural =
          viewBox === undefined
            ? { width: Math.max(0, outline?.right ?? 0), height: Math.max(0, outline?.bottom ?? 0) }
            : { width: viewBox.width, height: viewBox.height }
        const givenW = own(node, "width", room, where)
        const givenH = own(node, "height", room, where)
        const aspect = node.aspect ?? (viewBox === undefined ? undefined : natural.width / natural.height)
        let width: number
        let height: number
        if (givenW === undefined && givenH === undefined) {
          if (viewBox === undefined) {
            width = bound(node, "width", natural.width)
            height = bound(node, "height", natural.height)
          } else {
            // Its viewBox's width, at the aspect it's given or its own, scaled into the room and its
            // bounds, keeping that aspect.
            const base =
              node.aspect === undefined ? natural : { width: natural.width, height: natural.width / node.aspect }
            ;({ width, height } = naturally(node, base, room))
          }
        } else {
          const kept = aspect === undefined ? undefined : aspectKept(node, aspect, givenW, givenH, room, where)
          width = kept?.width ?? givenW ?? bound(node, "width", natural.width)
          height = kept?.height ?? givenH ?? bound(node, "height", natural.height)
        }
        return {
          width,
          height,
          emit: withEffects(node, { width, height }, (x, y) => {
            const scaleX = viewBox === undefined ? 1 : width / natural.width
            const scaleY = viewBox === undefined ? 1 : height / natural.height
            return {
              _tag: "Path",
              d: SvgPath.mapped(node.d, {
                scaleX,
                scaleY,
                moveX: x - (viewBox?.x ?? 0) * scaleX,
                moveY: y - (viewBox?.y ?? 0) * scaleY,
              }),
              ...paintOf(node, x, y, width, height),
              ...(node.fillRule === undefined ? {} : { fillRule: node.fillRule }),
            }
          }),
        }
      }
      case "TextPath": {
        const bounds = (["minWidth", "maxWidth", "minHeight", "maxHeight"] as const).filter(
          (key) => node[key] !== undefined,
        )
        if (bounds.length > 0) {
          warn(
            where,
            "ignored",
            `text along a curve follows its curve, unwrapped and unshrunk, so its ${bounds.join(" and ")} has no say on it: remove ${bounds.length === 1 ? "it" : "them"}, or change the curve`,
          )
        }
        const outline = SvgPath.extent(node.path.d)
        const curve = { ...node, minWidth: undefined, maxWidth: undefined, minHeight: undefined, maxHeight: undefined }
        const width = own(curve, "width", room, where) ?? Math.max(0, outline?.right ?? 0)
        const height = own(curve, "height", room, where) ?? Math.max(0, outline?.bottom ?? 0)
        return {
          width,
          height,
          emit: withEffects(node, { width, height }, (x, y) => ({
            _tag: "TextPath",
            x,
            y,
            path: node.path,
            text: node.text,
            // Drawn moved to (x, y), its gradient is in the curve's own coordinates.
            ...glyphsOf(node, 0, 0, width, height),
          })),
        }
      }
      case "Text":
        return layText(node, room, where)
      case "Image":
      case "Video": {
        const natural = sizes.get(node.asset) ?? { width: 0, height: 0 }
        const givenW = own(node, "width", room, where)
        const givenH = own(node, "height", room, where)
        let width: number
        let height: number
        if (givenW === undefined && givenH === undefined && natural.width > 0 && natural.height > 0) {
          // Its natural width, at the aspect it's given or its own, scaled down into the room and its
          // most, keeping that aspect.
          const base =
            node.aspect === undefined ? natural : { width: natural.width, height: natural.width / node.aspect }
          ;({ width, height } = naturally(node, base, room))
        } else {
          const aspect = node.aspect ?? (natural.height > 0 ? natural.width / natural.height : 1)
          const kept = aspectKept(node, aspect, givenW, givenH, room, where)
          width = kept?.width ?? 0
          height = kept?.height ?? 0
        }
        return {
          width,
          height,
          emit: withEffects(node, { width, height }, (x, y) => leafOf(node, x, y, width, height, where)),
        }
      }
      case "Group":
        return layGroup(node, room, where)
    }
  }

  /** How a shape is painted, its gradients put in its box at (`x`, `y`). */
  const paintOf = (node: Scene.Node & Scene.ShapeStyle, x: number, y: number, width: number, height: number) => ({
    ...(node.fill === undefined ? {} : { fill: gradientIn(node.fill, x, y, width, height) }),
    ...(node.fillOpacity === undefined ? {} : { fillOpacity: node.fillOpacity }),
    ...(node.stroke === undefined ? {} : { stroke: node.stroke }),
    ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
  })

  const glyphsOf = (
    node: Scene.Text | Scene.TextPath,
    x: number,
    y: number,
    width: number,
    height: number,
    align: Point = node.textAlign ?? "start",
  ) => ({
    fontSize: node.fontSize,
    fill: gradientIn(node.fill, x, y, width, height),
    ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
    ...(node.family === undefined ? {} : { family: node.family }),
    ...(align === "start" ? {} : { anchor: align === "center" ? ("middle" as const) : ("end" as const) }),
    ...(node.letterSpacing === undefined ? {} : { letterSpacing: node.letterSpacing }),
    ...(node.stroke === undefined ? {} : { stroke: node.stroke }),
  })

  const leafOf = (
    node: Scene.Rect | Scene.Ellipse | Scene.Pixels | Scene.Image | Scene.Video,
    x: number,
    y: number,
    width: number,
    height: number,
    where: Where,
  ): Drawn.Node => {
    switch (node._tag) {
      case "Rect":
        return {
          _tag: "Rect",
          x,
          y,
          width,
          height,
          ...radiusOf(node.radius, width, height),
          ...paintOf(node, x, y, width, height),
        }
      case "Ellipse":
        return {
          _tag: "Ellipse",
          cx: x + width / 2,
          cy: y + height / 2,
          rx: width / 2,
          ry: height / 2,
          ...paintOf(node, x, y, width, height),
        }
      case "Image":
      case "Video":
        return {
          ...(node._tag === "Image"
            ? { _tag: "Image" as const, asset: node.asset }
            : { _tag: "Video" as const, asset: node.asset, time: node.time }),
          x,
          y,
          width,
          height,
          ...(node.fit === undefined ? {} : { fit: node.fit }),
          ...(node.sampling === undefined ? {} : { sampling: node.sampling }),
          ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
        }
      case "Pixels": {
        const inputs = node.inputs?.map((input, index) => ({
          name: input.name,
          width: input.width,
          height: input.height,
          // A texture is its contents' frame: what it holds is laid out there as a frame's root is,
          // and painted in the order of their `zIndex`.
          ...layInside(
            input.children,
            input.width,
            input.height,
            { at: `${where.at} › texture[${index}] "${input.name}"`, node: `${where.node}:${index}` },
            ".",
            { direction: "overlap", fit: "expand" },
          ),
        }))
        return {
          _tag: "Pixels",
          source: node.source,
          ...(node.params === undefined ? {} : { params: node.params }),
          x,
          y,
          width,
          height,
          ...(node.resolution === undefined ? {} : { resolution: node.resolution }),
          ...(node.sampling === undefined ? {} : { sampling: node.sampling }),
          ...(node.opacity === undefined ? {} : { opacity: node.opacity }),
          ...(inputs === undefined ? {} : { inputs }),
        }
      }
    }
  }

  /**
   * Nodes laid out in a box of their own, `width` by `height`, tight, as a frame's root is: each laid
   * node at its index, and the order they're painted in when their `zIndex` changes it.
   */
  const layInside = (
    children: ReadonlyArray<Scene.Node>,
    width: number,
    height: number,
    where: Where,
    sign = ".",
    layout?: Scene.Overlap,
  ): Inside => {
    const inside: Scene.Group = { _tag: "Group", width, height, children, ...(layout === undefined ? {} : { layout }) }
    const laid = layGroup(inside, tightRoom(width, height), where, sign)
    const drawn = laid.emit(0, 0)
    if (drawn._tag !== "Group") return { children: [drawn] }
    return drawn.order === undefined ? { children: drawn.children } : { children: drawn.children, order: drawn.order }
  }

  // --- Text --------------------------------------------------------------------------------------

  const layText = (node: Scene.Text, room: Room, where: Where): Sized => {
    const givenW = own(node, "width", room, where)
    const wrap = least(givenW ?? room.width, node.maxWidth)
    const givenH = own(node, "height", room, where)
    const height = givenH ?? least(room.height, node.maxHeight)
    const lineHeight = node.lineHeight ?? 1.2
    /** Where its gradients are put: nowhere while it's measured, its box once it's placed. */
    type Into = (fill: Scene.Fill) => Drawn.Fill
    const runsOf = (
      runs: ReadonlyArray<Scene.Run>,
      scale: number,
      into: Into,
    ): readonly [Drawn.Run, ...Array<Drawn.Run>] => {
      const [first, ...rest] = runs.map((run) => runOf(run, scale, into))
      return [first ?? { text: "" }, ...rest]
    }
    const runOf = (run: Scene.Run, scale: number, into: Into): Drawn.Run => ({
      text: run.text,
      ...(run.fill === undefined ? {} : { fill: into(run.fill) }),
      ...(run.family === undefined ? {} : { family: run.family }),
      ...(run.opacity === undefined ? {} : { opacity: run.opacity }),
      ...(run.fontSize === undefined ? {} : { fontSize: run.fontSize * scale }),
      ...(run.box === undefined ? {} : { box: { ...run.box, fill: into(run.box.fill) } }),
    })
    const measuring: Into = (fill) => gradientIn(fill, 0, 0, 0, 0)
    const given: ReadonlyArray<Scene.Run> = node.runs ?? [{ text: node.text }]
    /** The text set from `runs` at a share of its size, at (0, 0), wrapped at `wrap`. */
    const set = (runs: ReadonlyArray<Scene.Run>, scale: number, into: Into = measuring): Drawn.Text => ({
      _tag: "Text",
      x: 0,
      y: 0,
      text: runs.map(({ text }) => text).join(""),
      ...(node.runs === undefined ? {} : { runs: runsOf(runs, scale, into) }),
      fontSize: node.fontSize * scale,
      fill: "#000000",
      ...(node.family === undefined ? {} : { family: node.family }),
      ...(node.letterSpacing === undefined ? {} : { letterSpacing: node.letterSpacing * scale }),
      lineHeight,
      ...(wrap === undefined ? {} : { maxWidth: Math.max(wrap, 1e-6) }),
    })
    const fits = (runs: ReadonlyArray<Scene.Run>, scale: number) => {
      const laid = layoutText(set(runs, scale), fonts)
      return (
        (wrap === undefined || laid.lines.every(({ width }) => width <= wrap + 1e-6)) &&
        (height === undefined || laid.bounds.bottom - laid.bounds.top <= height + 1e-6) &&
        (node.maxLines === undefined || laid.lines.length <= node.maxLines)
      )
    }
    // With a smallest size, it shrinks until it fits its width, its height and its lines.
    let scale = 1
    if (node.minFontSize !== undefined && node.fontSize > 0 && !fits(given, 1)) {
      const smallest = Math.min(1, node.minFontSize / node.fontSize)
      if (fits(given, smallest)) {
        let [low, high] = [smallest, 1]
        for (let step = 0; step < 14; step++) {
          const middle = (low + high) / 2
          if (fits(given, middle)) low = middle
          else high = middle
        }
        scale = low
      } else scale = smallest
    }
    // Only lines it was told to keep to cut it, at a word, ending in "…".
    let runs = given
    if (node.maxLines !== undefined && !lineCount(set(runs, scale), node.maxLines)) {
      const words = wordsOf(given)
      let [low, high] = [0, words.length]
      while (high - low > 1) {
        const middle = Math.floor((low + high) / 2)
        if (lineCount(set(cut(words, middle), scale), node.maxLines)) low = middle
        else high = middle
      }
      runs = cut(words, low)
      const kept = runs.map(({ text }) => text).join("")
      const whole = given.map(({ text }) => text).join("")
      warn(
        where,
        "cut",
        `maxLines ${node.maxLines} cut its text after ${JSON.stringify(kept)}, losing ${JSON.stringify(whole.slice(Math.max(0, kept.length - 1)).trim())}`,
      )
    }
    const laid = layoutText(set(runs, scale), fonts)
    const { bounds, lines } = laid
    const top = bounds.top
    const width = givenW ?? bound(node, "width", bounds.width)
    const measured = bounds.bottom - top
    // Taller than it may be even at its smallest size, its lines run past its box.
    if (height !== undefined && measured > height + 0.5) {
      warn(
        where,
        "overflow",
        `its ${lines.length} lines at ${round(node.fontSize * scale)} px are ${round(measured)} high, past the ${round(height)} it has: shorten it, give it more room, or ${node.minFontSize === undefined ? "a minFontSize" : "a smaller minFontSize"}`,
      )
    }
    // Held to a height, by its own or a tight room, its box is that height; else its lines'.
    const boxHeight = givenH ?? bound(node, "height", measured)
    const firstBaseline = (lines[0]?.baseline ?? 0) - top
    const lastBaseline = (lines.at(-1)?.baseline ?? 0) - top
    // A line alone in a box as wide as it has nowhere to move, and keeps its ink on its box; in a
    // wider one, its own width, a tight room's or its least, it follows where it's placed.
    const follows = lines.length > 1 || node.width !== undefined || width > bounds.width + 1e-6
    const align = node.textAlign ?? (follows ? placedAlong.get(node) : undefined) ?? "start"
    return {
      width,
      height: boxHeight,
      baseline: firstBaseline,
      lastBaseline,
      emit: withEffects(node, { width, height: boxHeight }, (x, y) => {
        // Its spans' gradients, as its own, are in its box.
        const text = set(runs, scale, (fill) => gradientIn(fill, x, y, width, boxHeight))
        return {
          ...text,
          x: align === "start" ? x - bounds.left : x + share(align) * width,
          y: y - top,
          ...glyphsOf(node, x, y, width, boxHeight, align),
          fontSize: node.fontSize * scale,
          ...(node.letterSpacing === undefined ? {} : { letterSpacing: node.letterSpacing * scale }),
        }
      }),
    }
  }

  /** Whether laid text keeps to `most` lines. */
  const lineCount = (text: Drawn.Text, most: number) => layoutText(text, fonts).lines.length <= most

  // --- Groups ------------------------------------------------------------------------------------

  const tightRoom = (width: number, height: number): Room => ({
    width,
    height,
    tightWidth: true,
    tightHeight: true,
    basisWidth: width,
    basisHeight: height,
  })

  // Where its group places each text across, which its lines follow unless it says `textAlign`: a
  // title centered in its group, or pinned by its middle, has its lines centered too.
  const placedAlong = new WeakMap<Scene.Node, Point>()
  const placeAlong = (child: Scene.Node, point: Point | undefined) => {
    if (child._tag === "Text" && point !== undefined) placedAlong.set(child, point)
  }

  // A child measured by its content along the axes it would fill, as CSS's stretch measures it.
  // Axes marked here are being measured by content on behalf of a parent that doesn't know its size
  // yet, so growing grandchildren inside don't collapse to zero while measured.
  const contentOnly = new WeakMap<Scene.Node, Map<string, Scene.Node>>()
  const strippedAxes = new WeakMap<Scene.Node, ReadonlySet<Axis>>()
  const byContent = (child: Scene.Node, axes: ReadonlyArray<Axis>, mark: ReadonlyArray<Axis> = []): Scene.Node => {
    const along = axes.filter((axis) => fills(child, axis))
    const marked = new Set([...along, ...mark])
    if (marked.size === 0) return child
    const key = `${along.join(",")}|${[...marked].sort().join(",")}`
    let held = contentOnly.get(child)
    if (held === undefined) contentOnly.set(child, (held = new Map<string, Scene.Node>()))
    const cached = held.get(key)
    if (cached !== undefined) return cached
    // A shape by content is nothing; anything else is as big as what it holds.
    const unsized = isShape(child) ? 0 : undefined
    const made: Scene.Node = {
      ...child,
      ...(along.includes("width") ? { width: unsized } : {}),
      ...(along.includes("height") ? { height: unsized } : {}),
    }
    strippedAxes.set(made, marked)
    held.set(key, made)
    const placed = placedAlong.get(child)
    if (placed !== undefined) placedAlong.set(made, placed)
    return made
  }

  interface Placed {
    readonly index: number
    readonly sized: Sized
    readonly x: number
    readonly y: number
  }

  const layGroup = (
    node: Scene.Group,
    room: Room,
    here: Where,
    sign = ".",
    whereOf?: (child: Scene.Node, index: number) => Where,
  ): Sized => {
    const layout: Scene.Layout = node.layout ?? { direction: "overlap" }
    const pad = sides(layout.padding)
    const padX = pad.left + pad.right
    const padY = pad.top + pad.bottom
    let ownW = own(node, "width", room, here)
    let ownH = own(node, "height", room, here)
    const { aspect } = node
    if (aspect !== undefined) {
      // Sized by what it holds, it's the least box of its aspect around that, as wide as its room
      // and its most let it be: a group keeps its aspect as a leaf does.
      const content =
        ownW === undefined && ownH === undefined
          ? measure(() => layGroup({ ...node, aspect: undefined }, room, here, sign, whereOf))
          : undefined
      const wide =
        content === undefined
          ? ownW
          : Math.min(
              Math.max(content.width, content.height * aspect),
              least(room.width, node.maxWidth) ?? Number.POSITIVE_INFINITY,
            )
      const kept = aspectSized(node, wide, content === undefined ? ownH : undefined, room, here)
      ownW = kept.width
      ownH = kept.height
    }
    const inside = (outer: number | undefined, padding: number) =>
      outer === undefined ? undefined : Math.max(0, outer - padding)
    const innerW = inside(ownW, padX)
    const innerH = inside(ownH, padY)
    const maxW = inside(ownW ?? least(room.width, node.maxWidth), padX)
    const maxH = inside(ownH ?? least(room.height, node.maxHeight), padY)
    if ((ownW !== undefined && padX > ownW + 1e-6) || (ownH !== undefined && padY > ownH + 1e-6)) {
      warn(here, "overflow", `its padding is bigger than its box, ${round(ownW ?? 0)} by ${round(ownH ?? 0)}`)
    }
    /** Its inside, from what its children take, within its least and most. */
    const settle = (axis: Axis, given: number | undefined, content: number, padding: number) =>
      given ?? bound(node, axis, content + padding) - padding
    const childAt = (child: Scene.Node, index: number) =>
      whereOf?.(child, index) ?? named(here, child, index, `${here.node}${sign}${index}`)
    const roomOf = (
      width: number | undefined,
      tightWidth: boolean,
      height: number | undefined,
      tightHeight: boolean,
    ): Room => ({ width, height, tightWidth, tightHeight, basisWidth: innerW, basisHeight: innerH })
    const ignoreGrow = (child: Scene.Node, index: number) => {
      if (child.grow !== undefined) {
        warn(
          childAt(child, index),
          "ignored",
          `grow shares what a row or a column leaves, and its group is ${article(layout.direction)}: remove it`,
        )
      }
    }
    const placed: Array<Placed> = []
    let inW: number
    let inH: number
    let baseline: number | undefined
    let lastBaseline: number | undefined

    if (layout.direction === "overlap") {
      node.children.forEach(ignoreGrow)
      for (const child of node.children) {
        const explicit = anchorAlong(child.anchor)
        placeAlong(child, child.at === undefined ? (explicit ?? alignOf(child.align, layout.align).x) : explicit)
      }
      const flowing = node.children.flatMap((child, index) => (positioned(child) ? [] : [{ child, index }]))
      const atPinned = node.children.flatMap((child, index) => (child.at !== undefined ? [{ child, index }] : []))
      const alignPinned = node.children.flatMap((child, index) =>
        child.at === undefined && child.anchor !== undefined ? [{ child, index }] : [],
      )
      // What fills an axis the group has no size along waits until the others size it.
      const waits = (child: Scene.Node) =>
        (fills(child, "width") && innerW === undefined) || (fills(child, "height") && innerH === undefined)
      // With `fit: "expand"`, what it places takes its whole inside along each axis it knows, as
      // Flutter's `StackFit.expand`: how a parent makes a component fill. A child with an `align`
      // of its own is placed there at its own size, as Flutter's `Align` takes the room and not
      // what it holds, and as the frame places an aligned root.
      const expands = (child: Scene.Node) => layout.fit === "expand" && child.align === undefined
      const flowRoom = (child: Scene.Node, width: number | undefined, height: number | undefined) => {
        const tightW = fills(child, "width") || (expands(child) && width !== undefined)
        const tightH = fills(child, "height") || (expands(child) && height !== undefined)
        return roomOf(tightW ? width : maxW, tightW, tightH ? height : maxH, tightH)
      }
      // Pinned at a point, it gets no room but what it fills, as Flutter's positioned children.
      const atRoom = (child: Scene.Node, width: number | undefined, height: number | undefined) =>
        roomOf(
          fills(child, "width") ? width : undefined,
          fills(child, "width"),
          fills(child, "height") ? height : undefined,
          fills(child, "height"),
        )
      const laid = new Map<number, Sized>()
      for (const { child, index } of flowing.filter(({ child }) => !waits(child))) {
        laid.set(index, lay(child, flowRoom(child, innerW, innerH), childAt(child, index)))
      }
      for (const { child, index } of atPinned.filter(({ child }) => !waits(child))) {
        laid.set(index, lay(child, atRoom(child, innerW, innerH), childAt(child, index)))
      }
      // Padding insets all it holds, placed or pinned: `at` and `align` measure the same inside,
      // `width` by `height`.
      const pin = (child: Scene.Node, sized: Sized, width: number, height: number) => {
        const { at, anchor } = child
        const align = alignOf(child.align, layout.align)
        const x = pad.left + (at === undefined ? share(align.x) * width : resolve(at.x, width))
        const y = pad.top + (at === undefined ? share(align.y) * height : resolve(at.y, height))
        const ax = anchorOf(anchor, "x", at === undefined ? align.x : hugsLines(child) ? child.textAlign : undefined)
        const ay = anchorOf(anchor, "y", at === undefined ? align.y : undefined)
        const top =
          y -
          (ay === "baseline"
            ? (sized.baseline ?? 0)
            : ay === "lastBaseline"
              ? (sized.lastBaseline ?? 0)
              : share(ay) * sized.height)
        return { x: x - share(ax) * sized.width, y: top }
      }
      // Its size: its placed children's biggest, and as far as what's pinned by `at` reaches from
      // its top-left, as an SVG `<g>`'s drawings and a path's outline do. What's pinned by `align`
      // is placed by its size, so it doesn't size it, as SwiftUI's `overlay` doesn't.
      const reachOf = (child: Scene.Node, sized: Sized) => {
        const { at } = child
        if (at === undefined) return positioned(child) ? [] : [{ right: sized.width, bottom: sized.height }]
        const corner = pin(child, sized, 0, 0)
        return [
          {
            right: typeof at.x === "number" ? Math.max(0, corner.x - pad.left + sized.width) : 0,
            bottom: typeof at.y === "number" ? Math.max(0, corner.y - pad.top + sized.height) : 0,
          },
        ]
      }
      const reached = [...laid].flatMap(([index, sized]) => reachOf(node.children[index] ?? node, sized))
      // What waits to fill an axis has a size of its own along the other, which sizes the group
      // too: measured by its content where it fills, it reaches along the axes it doesn't.
      const waiting = [...flowing, ...atPinned].filter(({ child }) => waits(child))
      const partly = waiting.flatMap(({ child, index }) => {
        const make = child.at === undefined ? flowRoom : atRoom
        const measured = byContent(child, ["width", "height"])
        const sized = measure(() => lay(measured, make(measured, innerW, innerH), childAt(child, index)))
        return reachOf(child, sized).map(({ right, bottom }) => ({
          right: fills(child, "width") ? 0 : right,
          bottom: fills(child, "height") ? 0 : bottom,
        }))
      })
      const all = [...reached, ...partly]
      inW = settle("width", innerW, Math.max(0, ...all.map(({ right }) => right)), padX)
      inH = settle("height", innerH, Math.max(0, ...all.map(({ bottom }) => bottom)), padY)
      // Whether it has a size along an axis to fill: its own, what it holds, one that doesn't fill
      // it, or its least.
      const roomAlong = (axis: Axis) =>
        (axis === "width" ? innerW : innerH) !== undefined ||
        reached.length > 0 ||
        waiting.some(({ child }) => !fills(child, axis)) ||
        (axis === "width" ? node.minWidth : node.minHeight) !== undefined
      for (const { child, index } of waiting) {
        if ((fills(child, "width") && !roomAlong("width")) || (fills(child, "height") && !roomAlong("height"))) {
          fail(
            childAt(child, index),
            "FillWithoutRoom",
            `it fills a group that has no size, and nothing else in the group sizes it: give the group a width and a height, or "fill"`,
          )
        }
        const make = child.at === undefined ? flowRoom : atRoom
        laid.set(index, lay(child, make(child, inW, inH), childAt(child, index)))
      }
      // Pinned to a point of its inside, it may take up to the inside, as SwiftUI's `overlay`
      // proposes its base's size; a group nothing sized has no inside to offer.
      for (const { child, index } of alignPinned) {
        const width = roomAlong("width") ? inW : undefined
        const height = roomAlong("height") ? inH : undefined
        laid.set(
          index,
          lay(child, roomOf(width, fills(child, "width"), height, fills(child, "height")), childAt(child, index)),
        )
      }
      for (const [index, sized] of laid) {
        const child = node.children[index] ?? node
        if (positioned(child)) {
          const at = pin(child, sized, inW, inH)
          placed.push({ index, sized, x: at.x, y: at.y })
        } else {
          const align = alignOf(child.align, layout.align)
          placed.push({
            index,
            sized,
            x: pad.left + share(align.x) * (inW - sized.width),
            y: pad.top + share(align.y) * (inH - sized.height),
          })
        }
      }
      placed.sort((a, b) => a.index - b.index)
      // Its baseline is its highest placed child's, as Flutter's `Stack`'s is.
      const placedOnes = placed.filter(({ index }) => !positioned(node.children[index] ?? node))
      const firsts = placedOnes.flatMap(({ y, sized }) => (sized.baseline === undefined ? [] : [y + sized.baseline]))
      const lasts = placedOnes.flatMap(({ y, sized }) =>
        sized.lastBaseline === undefined ? [] : [y + sized.lastBaseline],
      )
      if (firsts.length > 0) baseline = Math.min(...firsts)
      if (lasts.length > 0) lastBaseline = Math.max(...lasts)
    } else if (layout.direction === "grid") {
      node.children.forEach(ignoreGrow)
      const gap = layout.gap ?? 0
      const across = innerW ?? maxW
      if (across === undefined) {
        fail(
          here,
          "GridWithoutWidth",
          `a grid shares its width between its columns, and it has none: give it a width, or "fill"`,
        )
      }
      const W = across ?? 0
      const { columns } = layout
      const count =
        typeof columns === "number"
          ? columns
          : "min" in columns
            ? Math.max(1, Math.floor((W + gap) / Math.max(1, columns.min + gap)))
            : columns.length
      const spec: ReadonlyArray<number | "auto" | "fill"> =
        typeof columns === "number" || "min" in columns ? Array.from({ length: count }, () => "fill" as const) : columns
      const cells = node.children.map((child, index) => ({ child, index }))
      for (const { child } of cells) placeAlong(child, alignOf(child.align, layout.align).x)
      for (const { child, index } of cells.filter(({ child }) => positioned(child))) {
        warn(
          childAt(child, index),
          "ignored",
          "a grid places its cells, so this one's at and anchor have no say: remove them, or put it in a group whose children overlap, the default",
        )
      }
      // Columns: pixels; "auto", its widest cell's content; "fill", a share of what's left. Columns
      // crowded by their content share the width as a row's children do: each at most an even
      // share, beside the ones that fill, and their cells wrap to it.
      const wants = spec.map((column, c) =>
        column !== "auto"
          ? 0
          : Math.max(
              0,
              ...cells
                .filter((_, i) => i % count === c)
                .map(
                  ({ child, index }) =>
                    measure(() =>
                      lay(
                        byContent(child, ["width", "height"]),
                        roomOf(undefined, false, undefined, false),
                        childAt(child, index),
                      ),
                    ).width,
                ),
            ),
      )
      const fixedSum = sum(spec.map((column) => (typeof column === "number" ? column : 0)))
      const fillCount = spec.filter((column) => column === "fill").length
      const free = Math.max(0, W - gap * (count - 1) - fixedSum)
      const level = waterLevel(
        spec.flatMap((column, c) => (column === "auto" ? [wants[c] ?? 0] : [])),
        free,
        fillCount,
      )
      const autos = spec.map((column, c) => (column === "auto" ? Math.min(wants[c] ?? 0, level) : 0))
      const left = Math.max(0, free - sum(autos))
      const widths = spec.map((column, c) =>
        typeof column === "number" ? column : column === "auto" ? (autos[c] ?? 0) : left / Math.max(1, fillCount),
      )
      const rows = Array.from({ length: Math.ceil(cells.length / count) }, (_, r) =>
        cells.slice(r * count, r * count + count),
      )
      // A cell fills its cell along each axis neither it nor the grid aligns, but for what keeps an
      // aspect of its own (a picture, a path in a viewBox, an `aspect`), which sits at the start, as
      // CSS grid doesn't stretch items with an aspect ratio.
      const keepsAspect = (child: Scene.Node) =>
        child.aspect !== undefined ||
        child._tag === "Image" ||
        child._tag === "Video" ||
        (child._tag === "Path" && child.viewBox !== undefined)
      const alignIn = (child: Scene.Node) => {
        const align = alignOf(child.align, layout.align)
        return keepsAspect(child) ? { x: align.x ?? "start", y: align.y ?? "start" } : align
      }
      const cellRoom = (c: number, child: Scene.Node, height: number | undefined, tightHeight: boolean) =>
        roomOf(widths[c] ?? 0, alignIn(child).x === undefined, height, tightHeight)
      const evenRow =
        innerH === undefined ? undefined : Math.max(0, (innerH - gap * (rows.length - 1)) / Math.max(1, rows.length))
      const heights = rows.map(
        (row) =>
          evenRow ??
          Math.max(
            0,
            ...row.map(
              ({ child, index }, c) =>
                measure(() =>
                  lay(byContent(child, ["height"]), cellRoom(c, child, undefined, false), childAt(child, index)),
                ).height,
            ),
          ),
      )
      // Its least may make it taller than its rows: they share the rest, as CSS's auto rows stretch.
      if (innerH === undefined && rows.length > 0) {
        const content = sum(heights) + gap * (rows.length - 1)
        const extra = settle("height", undefined, content, padY) - content
        if (extra > 1e-6) heights.forEach((size, r) => (heights[r] = size + extra / rows.length))
      }
      let top = pad.top
      for (const [r, row] of rows.entries()) {
        const rowHeight = heights[r] ?? 0
        let x = pad.left
        for (const [c, { child, index }] of row.entries()) {
          const cellWidth = widths[c] ?? 0
          const align = alignIn(child)
          const sized = lay(
            child,
            cellRoom(c, child, rowHeight, align.y === undefined || fills(child, "height")),
            childAt(child, index),
          )
          placed.push({
            index,
            sized,
            x: x + share(align.x) * (cellWidth - sized.width),
            y: top + share(align.y) * (rowHeight - sized.height),
          })
          x += cellWidth + gap
        }
        top += rowHeight + gap
      }
      inW = settle("width", innerW, sum(widths) + gap * (count - 1), padX)
      inH = settle("height", innerH, sum(heights) + gap * Math.max(0, rows.length - 1), padY)
    } else {
      const row = layout.direction === "row"
      const main: Axis = row ? "width" : "height"
      const cross: Axis = row ? "height" : "width"
      const innerMain = row ? innerW : innerH
      const innerCross = row ? innerH : innerW
      const maxMain = row ? maxW : maxH
      const maxCross = row ? maxH : maxW
      const gap = layout.gap ?? 0
      const sizeMain = (sized: Sized) => (row ? sized.width : sized.height)
      const sizeCross = (sized: Sized) => (row ? sized.height : sized.width)
      const flowRoom = (
        along: number | undefined,
        tightMain: boolean,
        acrossRoom: number | undefined,
        tightCross: boolean,
      ) => (row ? roomOf(along, tightMain, acrossRoom, tightCross) : roomOf(acrossRoom, tightCross, along, tightMain))

      const all = node.children.map((child, index) => ({ child, index }))
      if (!row) for (const { child } of all) placeAlong(child, alignOf(child.align, layout.align).x)
      for (const { child, index } of all) {
        if (positioned(child)) {
          warn(
            childAt(child, index),
            "ignored",
            `a ${layout.direction} places its children, so this one's at and anchor have no say: remove them, or put it in a group whose children overlap, the default`,
          )
        }
        if (child.grow !== undefined && child[main] !== undefined && child[main] !== "fill") {
          warn(
            childAt(child, index),
            "ignored",
            `it grows along its ${layout.direction}, which gives it its share as its ${main}, so its own ${main} has no say: remove it, or grow`,
          )
        }
        // In a row only a child's own `y` counts, in a column its `x`.
        const ignored = row ? alongX(child.align) : alongY(child.align)
        if (ignored !== undefined) {
          warn(
            childAt(child, index),
            "ignored",
            `a ${layout.direction} places its children along it by its justify, so its align's ${row ? "x" : "y"} has no say: remove it`,
          )
        }
      }
      const grows = (child: Scene.Node) => child.grow !== undefined || fills(child, main)
      const weight = (child: Scene.Node) => child.grow ?? (fills(child, main) ? 1 : 0)
      const unbounded = innerMain === undefined
      const contentMain = unbounded && strippedAxes.get(node)?.has(main) === true
      if (!contentMain) {
        for (const { child, index } of all.filter(({ child }) => grows(child) && unbounded)) {
          fail(
            childAt(child, index),
            "GrowWithoutRoom",
            `it ${child.grow === undefined ? "fills" : "grows"} along a ${layout.direction} that has no ${main}, so there's nothing to share: give the ${layout.direction} a ${main}, or "fill"`,
          )
        }
      }
      const flexes = (child: Scene.Node) => grows(child) && !unbounded
      const sizedAlong = (child: Scene.Node) => typeof child[main] === "number" || percent(child[main]) !== undefined
      const fillsAcross = (child: Scene.Node) => fills(child, cross)
      const wrapping = layout.direction === "row" && layout.wrap === true
      const crossKnown = innerCross !== undefined && !wrapping
      const crossAlign = (child: Scene.Node): Point | "baseline" => {
        const mine = row ? alongY(child.align) : alongX(child.align)
        return mine ?? layout.align ?? "start"
      }
      // While measuring a child along `main`, keep its final cross size when the cross axis is
      // already known, so a filling row inside a column measures at its real width instead of
      // collapsing its growing children.
      const measureAcross = (child: Scene.Node, stripMain: boolean) => {
        const known = fillsAcross(child) && crossKnown
        const strip: ReadonlyArray<Axis> = stripMain ? (known ? [main] : [cross, main]) : known ? [] : [cross]
        const mark: ReadonlyArray<Axis> = stripMain ? [main] : []
        return {
          measured: strip.length === 0 && mark.length === 0 ? child : byContent(child, strip, mark),
          across: known ? innerCross : maxCross,
          tightCross: known,
        }
      }

      // 1. What each takes along by its content. What grows is measured too where lines wrap, to
      //    know where they break, as Yoga and Compose's FlowRow do.
      const natural = new Map<number, Sized>()
      for (const { child, index } of all.filter(({ child }) => !flexes(child) || wrapping)) {
        const stuck = grows(child) && unbounded && !contentMain
        const { measured, across, tightCross } = measureAcross(child, flexes(child) || (grows(child) && contentMain))
        natural.set(
          index,
          measure(() =>
            lay(measured, flowRoom(stuck ? 0 : undefined, stuck, across, tightCross), childAt(child, index)),
          ),
        )
      }
      // What measures nothing either way, text at no size, takes no gap, as SwiftUI's empty views:
      // a title animated up from 0 doesn't push the rest a gap away.
      const empty = new Set(
        all.flatMap(({ child, index }) => {
          const sized = natural.get(index)
          return !flexes(child) && sized !== undefined && sized.width === 0 && sized.height === 0 ? [index] : []
        }),
      )
      const gapsIn = (line: ReadonlyArray<{ index: number }>) =>
        gap * Math.max(0, line.filter(({ index }) => !empty.has(index)).length - 1)
      const lines: Array<Array<{ child: Scene.Node; index: number }>> = []
      if (wrapping) {
        // What's empty takes no gap here either, so it moves no break.
        let used = 0
        let shown = 0
        for (const entry of all) {
          const along = sizeMain(natural.get(entry.index) ?? nothing)
          const blank = empty.has(entry.index)
          const line = lines.at(-1)
          if (line === undefined || (maxMain !== undefined && !blank && shown > 0 && used + gap + along > maxMain)) {
            lines.push([entry])
            used = along
            shown = blank ? 0 : 1
          } else {
            line.push(entry)
            used += blank || shown === 0 ? along : gap + along
            if (!blank) shown++
          }
        }
      } else lines.push(all)
      const lineOf = new Map(lines.flatMap((line, n) => line.map(({ index }) => [index, n] as const)))

      // 2. Shares along, line by line: what doesn't fit its content gets at most a water level of
      //    what's left, so a long title wraps instead of pushing out the rest; what grows shares the
      //    remainder by weight, 0 included.
      const along = new Map<number, { readonly size: number; readonly tight: boolean; readonly capped: boolean }>()
      for (const line of lines) {
        const gaps = gapsIn(line)
        const fixed = line.filter(({ child }) => !flexes(child) && sizedAlong(child))
        const auto = line.filter(({ child }) => !flexes(child) && !sizedAlong(child))
        const flexing = line.filter(({ child }) => flexes(child))
        const fixedSum = sum(fixed.map(({ index }) => sizeMain(natural.get(index) ?? nothing)))
        const bounded = innerMain ?? maxMain
        for (const { index } of fixed) {
          along.set(index, { size: sizeMain(natural.get(index) ?? nothing), tight: true, capped: false })
        }
        let autoSum = 0
        // One that grows where there's nothing to share was reported: it gets nothing.
        for (const { index } of auto.filter(({ child }) => grows(child) && !contentMain)) {
          along.set(index, { size: 0, tight: true, capped: false })
        }
        // Beside what grows, one that doesn't gets at most an even share, as SwiftUI's stacks offer
        // their least flexible children first. One that can't shrink to its share, text at its
        // smallest size, keeps what it takes, and the rest share what that leaves.
        let pending = auto.filter(({ child }) => !grows(child) || contentMain)
        let room = bounded === undefined ? undefined : Math.max(0, bounded - gaps - fixedSum)
        const growing = sum(flexing.map(({ child }) => weight(child)))
        while (pending.length > 0) {
          const level =
            room === undefined
              ? Number.POSITIVE_INFINITY
              : waterLevel(
                  pending.map(({ index }) => sizeMain(natural.get(index) ?? nothing)),
                  room,
                  growing,
                )
          const shares = pending.map(({ child, index }) => {
            const want = sizeMain(natural.get(index) ?? nothing)
            if (want <= level) return { index, size: want, capped: false }
            // Capped, it wraps to its cap and may take less: what grows beside it gets the rest.
            const { measured, across, tightCross } = measureAcross(child, grows(child) && contentMain)
            const taken = sizeMain(
              measure(() => lay(measured, flowRoom(level, false, across, tightCross), childAt(child, index))),
            )
            return { index, size: taken, capped: true }
          })
          const stubborn = shares.filter(({ size, capped }) => capped && size > level + 0.5)
          if (stubborn.length === 0 || stubborn.length === pending.length) {
            for (const { index, size, capped } of shares) {
              along.set(index, { size, tight: false, capped })
              autoSum += size
            }
            break
          }
          for (const { index, size } of stubborn) {
            along.set(index, { size, tight: false, capped: true })
            autoSum += size
          }
          room = room === undefined ? undefined : Math.max(0, room - sum(stubborn.map(({ size }) => size)))
          pending = pending.filter(({ index }) => !stubborn.some((taken) => taken.index === index))
        }
        // What grows shares what's left by weight. One its least or most holds is held there, and the
        // rest share what that leaves, as CSS's flexbox resolves flexible lengths: all held to their
        // most when they'd take too much in all, to their least when too little.
        let leftover = Math.max(0, (innerMain ?? 0) - gaps - fixedSum - autoSum)
        let open = flexing
        while (open.length > 0) {
          const weights = sum(open.map(({ child }) => weight(child)))
          const shares = open.map(({ child, index }) => {
            // Weights that add up to less than 1 take only that share of what's left, as CSS's flex-grow.
            const part = weights === 0 ? 0 : weights < 1 ? weight(child) : weight(child) / weights
            const want = leftover * part
            return { index, want, size: bound(child, main, want) }
          })
          const off = sum(shares.map(({ want, size }) => size - want))
          const held = shares.filter(({ want, size }) =>
            Math.abs(off) < 1e-6 ? Math.abs(size - want) > 1e-6 : off > 0 ? size > want + 1e-6 : size < want - 1e-6,
          )
          if (held.length === 0) {
            for (const { index, size } of shares) along.set(index, { size, tight: true, capped: false })
            break
          }
          for (const { index, size } of held) along.set(index, { size, tight: true, capped: false })
          leftover = Math.max(0, leftover - sum(held.map(({ size }) => size)))
          open = open.filter(({ index }) => !held.some((one) => one.index === index))
        }
      }

      // 3. Across: its own size, or the line's biggest child, those that fill across measured by
      //    their content, as CSS's stretch is. Then what fills across takes the line's.
      const layAt = (index: number, child: Scene.Node, acrossRoom: number | undefined, tightCross: boolean) => {
        const { size, tight, capped } = along.get(index) ?? { size: 0, tight: true, capped: false }
        const room = flowRoom(tight || capped ? size : undefined, tight, acrossRoom, tightCross)
        // What grows takes its share, whatever size it says along, as Flutter's `Expanded` does.
        return lay(child, flexes(child) ? { ...room, shared: main } : room, childAt(child, index))
      }
      const laid = new Map<number, Sized>()
      for (const { child, index } of all) {
        const stripMain = grows(child) && contentMain
        const target = stripMain ? byContent(child, [main], [main]) : child
        laid.set(
          index,
          fillsAcross(child) && crossKnown
            ? layAt(index, target, innerCross, true)
            : fillsAcross(child)
              ? measure(() =>
                  layAt(
                    index,
                    byContent(child, stripMain ? [cross, main] : [cross], stripMain ? [main] : []),
                    maxCross,
                    false,
                  ),
                )
              : layAt(index, target, maxCross, false),
        )
      }
      // By baseline, a line reaches from its highest ascent to its lowest descent, as Flutter's rows do.
      // What has no baseline sits at the top, so its height counts as any child's, not as a descent.
      const byBaseline = (line: ReadonlyArray<{ child: Scene.Node; index: number }>) => {
        const held = line.flatMap(({ child, index }) => {
          const sized = laid.get(index)
          return crossAlign(child) === "baseline" && sized?.baseline !== undefined ? [sized] : []
        })
        const above = Math.max(0, ...held.map((sized) => sized.baseline ?? 0))
        return above + Math.max(0, ...held.map((sized) => sized.height - (sized.baseline ?? 0)))
      }
      const lineCross = lines.map((line) =>
        crossKnown
          ? (innerCross ?? 0)
          : Math.max(0, byBaseline(line), ...line.map(({ index }) => sizeCross(laid.get(index) ?? nothing))),
      )
      // Its least, or its own size where its lines wrap, may make it bigger across than its lines:
      // they share the rest, as CSS's lines stretch, before what fills across takes theirs.
      if (!crossKnown && lines.length > 0) {
        const content = sum(lineCross) + gap * (lines.length - 1)
        const extra = settle(cross, innerCross, content, row ? padY : padX) - content
        if (extra > 1e-6) lineCross.forEach((size, n) => (lineCross[n] = size + extra / lines.length))
      }
      for (const { child, index } of all.filter(({ child }) => fillsAcross(child) && !crossKnown)) {
        const target = grows(child) && contentMain ? byContent(child, [main], [main]) : child
        laid.set(index, layAt(index, target, lineCross[lineOf.get(index) ?? 0] ?? 0, true))
      }

      // 4. Place, line by line.
      const used = (line: ReadonlyArray<{ index: number }>) =>
        sum(line.map(({ index }) => sizeMain(laid.get(index) ?? nothing))) + gapsIn(line)
      const mainInside = settle(main, innerMain, Math.max(0, ...lines.map(used)), row ? padX : padY)
      const crossInside = settle(
        cross,
        innerCross,
        sum(lineCross) + gap * Math.max(0, lines.length - 1),
        row ? padY : padX,
      )
      let lineStart = row ? pad.top : pad.left
      for (const [n, line] of lines.entries()) {
        const spare = Math.max(0, mainInside - used(line))
        const k = Math.max(1, line.filter(({ index }) => !empty.has(index)).length)
        const justify = layout.justify ?? "start"
        const [lead, between] =
          justify === "between"
            ? [0, k > 1 ? spare / (k - 1) : 0]
            : justify === "around"
              ? [spare / k / 2, spare / k]
              : justify === "evenly"
                ? [spare / (k + 1), spare / (k + 1)]
                : [share(justify) * spare, 0]
        const acrossLine = lines.length === 1 ? crossInside : (lineCross[n] ?? 0)
        const baselines = line.map(({ index }) => laid.get(index)?.baseline)
        const top = Math.max(
          0,
          ...line.flatMap(({ child }, i) => (crossAlign(child) === "baseline" ? [baselines[i] ?? 0] : [])),
        )
        let cursor = (row ? pad.left : pad.top) + lead
        for (const [i, { child, index }] of line.entries()) {
          const sized = laid.get(index) ?? nothing
          const align = crossAlign(child)
          // By baseline, what has none sits at the top, as Flutter's children do.
          const offset =
            align === "baseline" ? top - (baselines[i] ?? top) : share(align) * (acrossLine - sizeCross(sized))
          placed.push(
            row
              ? { index, sized, x: cursor, y: lineStart + offset }
              : { index, sized, x: lineStart + offset, y: cursor },
          )
          cursor += sizeMain(sized) + (empty.has(index) ? 0 : gap + between)
        }
        lineStart += acrossLine + gap
      }
      // A row's baseline is its highest child's, as Flutter's is; a column's, its first child's.
      // Its last is its lowest last line's.
      const firsts = placed.flatMap(({ y, sized }) => (sized.baseline === undefined ? [] : [y + sized.baseline]))
      const lasts = placed.flatMap(({ y, sized }) => (sized.lastBaseline === undefined ? [] : [y + sized.lastBaseline]))
      if (firsts.length > 0) baseline = row ? Math.min(...firsts) : firsts[0]
      if (lasts.length > 0) lastBaseline = Math.max(...lasts)
      inW = row ? mainInside : crossInside
      inH = row ? crossInside : mainInside
    }

    // What its content takes is held to its room, as Flutter's and Compose's are: more is overflow.
    const width = ownW ?? Math.min(inW + padX, room.width ?? Number.POSITIVE_INFINITY)
    const height = ownH ?? Math.min(inH + padY, room.height ?? Number.POSITIVE_INFINITY)
    // Held by its room to less than what it holds takes, its content runs past its own laid box:
    // check it against its own box, not its parent's, so a squeezed sibling is reported even when it
    // stays inside its parent.
    const heldW = ownW === undefined && inW + padX > width + 0.5
    const heldH = ownH === undefined && inH + padY > height + 0.5
    if (heldW || heldH) {
      warn(
        here,
        "overflow",
        `what it holds takes ${round(inW + padX)} by ${round(inH + padY)}, more than the ${round(width)} by ${round(height)} its group gives it: give it more room, or hold less`,
        here,
      )
    }
    // A group with a size of its own, or held to its most, says what it places runs past it.
    const sizedOwn =
      ownW !== undefined || ownH !== undefined || node.maxWidth !== undefined || node.maxHeight !== undefined
    if (!heldW && !heldH && sizedOwn) {
      for (const { index, sized: child, x, y } of placed) {
        const past = [
          x < -0.5 ? "left" : undefined,
          y < -0.5 ? "top" : undefined,
          x + child.width > width + 0.5 ? "right" : undefined,
          y + child.height > height + 0.5 ? "bottom" : undefined,
        ].filter((side) => side !== undefined)
        const kid = node.children[index]
        // A child pinned with `at` is where its author put it: only what the layout placed is its to answer for.
        if (past.length > 0 && kid !== undefined && kid.at === undefined) {
          warn(
            childAt(kid, index),
            "overflow",
            `it runs past its group's ${past.join(" and ")} edge${past.length > 1 ? "s" : ""}: it's ${round(child.width)} by ${round(child.height)} at (${round(x)}, ${round(y)}) in a group ${round(width)} by ${round(height)}`,
            here,
          )
        }
      }
    }
    // Paint by `zIndex`, then in the view's order.
    const depth = (index: number) => node.children[index]?.zIndex ?? 0
    const order = [...placed]
      .sort((a, b) => depth(a.index) - depth(b.index) || a.index - b.index)
      .map(({ index }) => index)
    const reordered = order.some((index, position) => index !== position)
    const { fill, stroke, fillOpacity } = node
    return {
      width,
      height,
      ...(baseline === undefined ? {} : { baseline }),
      ...(lastBaseline === undefined ? {} : { lastBaseline }),
      emit: (x, y) => {
        const byIndex = new Map(placed.map((entry) => [entry.index, entry]))
        const children = node.children.map((_, index) => {
          const entry = byIndex.get(index)
          return entry === undefined ? Drawn.Group({ children: [] }) : entry.sized.emit(entry.x, entry.y)
        })
        // A mask lets through the alpha it paints, the same in any order.
        const mask =
          node.mask === undefined
            ? undefined
            : layInside(node.mask, width, height, { at: `${here.at} › mask`, node: here.node }, "~").children
        return Drawn.Group({
          ...effectsOf(node, { width, height }, x, y),
          ...(mask === undefined ? {} : { mask }),
          ...(node.layer === undefined ? {} : { layer: node.layer, size: { width, height } }),
          ...(fill === undefined && stroke === undefined
            ? {}
            : {
                backdrop: {
                  _tag: "Rect",
                  x: 0,
                  y: 0,
                  width,
                  height,
                  ...radiusOf(node.radius, width, height),
                  ...(fill === undefined ? {} : { fill: gradientIn(fill, 0, 0, width, height) }),
                  ...(fillOpacity === undefined ? {} : { fillOpacity }),
                  ...(stroke === undefined ? {} : { stroke }),
                },
              }),
          ...(reordered ? { order } : {}),
          children,
        })
      },
    }
  }

  const root = frame.root
  const rootWhere: Where = { at: DrawnBy.of(root).at(-1)?.view ?? "frame", node: "r" }
  // A root pinned or aligned is placed in the frame as in a group the frame's size; one that
  // isn't fills it.
  const placedRoot = root.at !== undefined || root.align !== undefined || root.anchor !== undefined
  const sized = placedRoot
    ? layGroup(
        {
          _tag: "Group",
          width: frame.width,
          height: frame.height,
          layout: { direction: "overlap", fit: "expand" },
          children: [root],
        },
        tightRoom(frame.width, frame.height),
        rootWhere,
        ".",
        () => rootWhere,
      )
    : lay(root, tightRoom(frame.width, frame.height), rootWhere)
  const drawn = sized.emit(0, 0)
  const top: Drawn.Group = placedRoot
    ? Drawn.Group({ same: true, children: drawn._tag === "Group" ? drawn.children : [drawn] })
    : drawn._tag === "Group"
      ? drawn
      : Drawn.Group({ children: [drawn] })
  return {
    frame: Drawn.Frame({ width: frame.width, height: frame.height, root: top }),
    errors,
    findings,
    boxes,
    sources,
  }
}

/** A leaf drawn inside a group that has its effects: its own opacity is the group's. */
const withoutOpacity = (node: Drawn.Node): Drawn.Node => {
  if (node._tag === "Group" || !("opacity" in node) || node.opacity === undefined) return node
  return { ...node, opacity: undefined }
}

const round = (value: number) => Math.round(value * 10) / 10
const article = (direction: string) => (direction === "overlap" ? "an overlap" : `a ${direction}`)

/** What's left of `words`' first `count`, ending in "…". */
const cut = (words: ReadonlyArray<{ readonly run: Scene.Run; readonly text: string }>, count: number) => {
  const kept = words.slice(0, count)
  const runs: Array<Scene.Run> = []
  for (const { run, text } of kept) {
    const last = runs.at(-1)
    if (last !== undefined && sameStyle(last, run)) runs[runs.length - 1] = { ...last, text: last.text + text }
    else runs.push({ ...run, text })
  }
  const last = runs.at(-1)
  if (last === undefined) return [{ text: "…" }]
  runs[runs.length - 1] = { ...last, text: `${last.text.trimEnd()}…` }
  return runs
}

const sameStyle = (one: Scene.Run, other: Scene.Run) => {
  const { text: _a, ...a } = one
  const { text: _b, ...b } = other
  return JSON.stringify(a) === JSON.stringify(b)
}

/**
 * The words of runs, each with the run it's in and the spaces before it; the spaces that end a run
 * are a word of their own, so the next run's first word keeps them.
 */
const wordsOf = (runs: ReadonlyArray<Scene.Run>) =>
  runs.flatMap((run) => (run.text.match(/\s*\S+|\s+$/g) ?? []).map((text) => ({ run, text })))

const sizesByAssets = new WeakMap<object, Sizes>()

/**
 * The natural sizes of loaded pictures, for `lay`: the same object for the same assets, so every
 * frame drawn with them shares the layout cache.
 */
export const sizesOf = (assets: {
  readonly images: ReadonlyMap<string, Scene.Viewport>
  readonly videos: ReadonlyMap<string, Scene.Viewport>
}): Sizes => {
  const known = sizesByAssets.get(assets)
  if (known !== undefined) return known
  const sizes = new Map<string, Scene.Viewport>()
  for (const [id, { width, height }] of [...assets.images, ...assets.videos]) sizes.set(id, { width, height })
  sizesByAssets.set(assets, sizes)
  return sizes
}

/** A frame laid out to draw, or the first node in it that can't be. */
export const laidOut = (
  frame: Scene.Frame,
  fonts: Metrics.Fonts,
  sizes: Sizes,
): Effect.Effect<Drawn.Frame, FrameLayoutError> => {
  const laid = lay(frame, fonts, sizes)
  const [first] = laid.errors
  return first === undefined ? Effect.succeed(laid.frame) : Effect.fail(first)
}
