import { expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { Pixels, Scene, Video, VideoUI } from "corte-video"
import * as SvgPath from "../packages/core/src/internal/path-data.ts"
import * as Layout from "../packages/core/src/render/layout.ts"
import * as Svg from "../packages/core/src/render/svg.ts"
import { skia, services } from "./support.ts"

const rect = (more: Partial<Scene.Rect> = {}) => Scene.Rect({ fill: "#FFFFFF", ...more })

/** A frame 400 by 200 whose root holds `children`, laid out: where each node lands, and what's found. */
const laidOut = Effect.fnUntraced(function* (...children: ReadonlyArray<Scene.Node>) {
  const { loaded } = yield* skia()
  const frame = Scene.Frame({ width: 400, height: 200, root: Scene.Group({ children }) })
  const laid = Layout.lay(frame, loaded.fonts, new Map())
  return {
    laid,
    /** Where a node landed, in its group's coordinates. */
    box: (node: Scene.Node) => laid.boxes.get(node),
    problems: laid.errors.map(({ problem, node }) => [problem, node]),
    found: laid.findings.map(({ kind, node }) => [kind, node]),
  }
})

it.effect("places a child by align and anchor, or pins it at a point by its anchor", () =>
  Effect.gen(function* () {
    const centered = rect({ align: "center", width: 100, height: 50 })
    const pinned = rect({ at: { x: 100, y: 100 }, anchor: "center", width: 20, height: 20 })
    const corner = rect({ align: { x: "end", y: "start" }, width: 40, height: 40 })
    const { box } = yield* laidOut(centered, pinned, corner)
    expect(box(centered)).toEqual({ x: 150, y: 75, width: 100, height: 50 })
    expect(box(pinned)).toEqual({ x: 90, y: 90, width: 20, height: 20 })
    expect(box(corner)).toEqual({ x: 360, y: 0, width: 40, height: 40 })
  }).pipe(Effect.provide(services)),
)

it.effect("expands what it places to its whole inside, but places an aligned child at its own size", () =>
  Effect.gen(function* () {
    const { loaded } = yield* skia()
    const held = () => rect({ width: 100, height: 50 })
    const [first, second, third] = [held(), held(), held()]
    const stretched = Scene.Group({ children: [first] })
    const aligned = Scene.Group({ align: "center", children: [second] })
    const frame = Scene.Frame({
      width: 400,
      height: 200,
      root: Scene.Group({
        width: 400,
        height: 200,
        layout: { direction: "overlap", fit: "expand" },
        children: [stretched, aligned],
      }),
    })
    const laid = Layout.lay(frame, loaded.fonts, new Map())
    expect(laid.boxes.get(stretched)).toEqual({ x: 0, y: 0, width: 400, height: 200 })
    expect(laid.boxes.get(aligned)).toEqual({ x: 150, y: 75, width: 100, height: 50 })
    // The frame places an aligned root the same way.
    const root = Scene.Group({ align: { x: "end", y: "center" }, children: [third] })
    const alone = Layout.lay(Scene.Frame({ width: 400, height: 200, root }), loaded.fonts, new Map())
    expect(alone.boxes.get(root)).toEqual({ x: 300, y: 75, width: 100, height: 50 })
  }).pipe(Effect.provide(services)),
)

it.effect("lays a texture's contents out as the frame lays its root", () =>
  Effect.gen(function* () {
    const { loaded } = yield* skia()
    // A group of a ground and a pin fills the texture, as a root fills the frame; an aligned
    // child is placed in it at its own size.
    const held = Scene.Group({
      children: [rect({ width: "fill", height: "fill" }), rect({ at: { x: 10, y: 10 }, width: 20, height: 20 })],
    })
    const title = rect({ align: "center", width: 40, height: 20 })
    const pixels = Scene.Pixels({
      source: "Print",
      width: 400,
      height: 200,
      inputs: [{ name: "in", width: 300, height: 150, children: [held, title] }],
    })
    const frame = Scene.Frame({ width: 400, height: 200, root: Scene.Group({ children: [pixels] }) })
    const laid = Layout.lay(frame, loaded.fonts, new Map())
    expect(laid.boxes.get(held)).toEqual({ x: 0, y: 0, width: 300, height: 150 })
    expect(laid.boxes.get(title)).toEqual({ x: 130, y: 65, width: 40, height: 20 })
  }).pipe(Effect.provide(services)),
)

it.effect("lays several children of an h.texture out as it lays one", () =>
  Effect.gen(function* () {
    const { loaded } = yield* skia()
    const Plain = Pixels.source("Plain", { params: Schema.Struct({}), draw: ({ rgba }) => rgba.fill(255) })
    // A ground in a group of its own, and a title in the middle: the group takes the whole texture,
    // and the title its own size.
    const Wall = Video.view({
      name: "Wall",
      view: (h) =>
        h.pixels
          .source(Plain.with({}))
          .geometry({ width: "fill", height: "fill" })
          .children(
            h.texture
              .name("in")
              .geometry({ width: 300, height: 150 })
              .children(
                h.group(h.rect.geometry({ width: "fill", height: "fill" }).style({ fill: "#202020" })),
                h.rect.geometry({ align: "center", width: 40, height: 20 }).style({ fill: "#FFFFFF" }),
              ),
          ),
    })
    const { scene } = yield* VideoUI.prerender(Wall, {}, { width: 400, height: 200 })
    const [pixels] = scene.root._tag === "Group" ? scene.root.children : []
    const held = pixels?._tag === "Pixels" ? pixels.inputs?.[0]?.children[0] : undefined
    const [ground, title] = held?._tag === "Group" ? held.children : []
    if (ground === undefined || title === undefined) return yield* Effect.die("the texture's children aren't there")
    const laid = Layout.lay(scene, loaded.fonts, new Map())
    expect(laid.boxes.get(ground)).toEqual({ x: 0, y: 0, width: 300, height: 150 })
    expect(laid.boxes.get(title)).toEqual({ x: 130, y: 65, width: 40, height: 20 })
  }).pipe(Effect.provide(services)),
)

it.effect("sizes in pixels, shares of the inside and fill, bounded by its least and most, or by its aspect", () =>
  Effect.gen(function* () {
    const half = rect({ width: "50%", height: "fill" })
    const capped = rect({ width: "fill", maxWidth: 100, height: 10 })
    const floored = rect({ width: 10, minWidth: 30, height: 10 })
    const wide = rect({ width: 100, aspect: 2 })
    const group = Scene.Group({
      layout: { direction: "overlap", padding: 10 },
      width: 400,
      height: 200,
      children: [half, capped, floored, wide],
    })
    const { box } = yield* laidOut(group)
    // Inside the padding: 380 by 180.
    expect(box(half)).toEqual({ x: 10, y: 10, width: 190, height: 180 })
    expect(box(capped)?.width).toBe(100)
    expect(box(floored)?.width).toBe(30)
    expect(box(wide)).toMatchObject({ width: 100, height: 50 })
  }).pipe(Effect.provide(services)),
)

it.effect("shares what a row leaves by grow, and fixes first what can't take its share", () =>
  Effect.gen(function* () {
    const one = rect({ grow: 1, height: 10 })
    const two = rect({ grow: 2, height: 10 })
    const fixed = rect({ width: 60, height: 10 })
    const growing = yield* laidOut(
      Scene.Group({ layout: { direction: "row" }, width: 300, children: [one, two, fixed] }),
    )
    expect([growing.box(one)?.width, growing.box(two)?.width, growing.box(fixed)?.x]).toEqual([80, 160, 240])

    // Two that want more than half: the one held to 50 takes 50, and the other the 250 left, not
    // an even 150 that leaves 100 unused.
    const held = Scene.Group({ maxWidth: 50, children: [rect({ width: 200, height: 10 })] })
    const wide = Scene.Group({ children: [rect({ width: 400, height: 10 })] })
    const sharing = yield* laidOut(Scene.Group({ layout: { direction: "row" }, width: 300, children: [held, wide] }))
    expect([sharing.box(held)?.width, sharing.box(wide)?.width]).toEqual([50, 250])
    // Each holds more than it gets, its most's 50 and the 250 left, so each says so.
    expect(sharing.found).toEqual([
      ["overflow", "r.0.0.0"],
      ["overflow", "r.0.1"],
    ])
  }).pipe(Effect.provide(services)),
)

it.effect("leaves no gap beside what draws nothing in a column, and wraps a row onto new lines", () =>
  Effect.gen(function* () {
    const first = rect({ width: 10, height: 10 })
    const last = rect({ width: 10, height: 10 })
    const column = yield* laidOut(
      Scene.Group({ layout: { direction: "column", gap: 10 }, children: [first, Scene.Group({ children: [] }), last] }),
    )
    expect(column.box(last)?.y).toBe(20)

    const cells = [rect({ width: 40, height: 10 }), rect({ width: 40, height: 10 }), rect({ width: 40, height: 10 })]
    const row = yield* laidOut(
      Scene.Group({ layout: { direction: "row", gap: 10, wrap: true }, width: 100, children: cells }),
    )
    expect(cells.map((cell) => row.box(cell))).toMatchObject([
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 0, y: 20 },
    ])
  }).pipe(Effect.provide(services)),
)

it.effect("lays cells out in a grid's columns, as many as fit when it names their least width", () =>
  Effect.gen(function* () {
    const cells = () => [rect({ height: 20 }), rect({ height: 20 }), rect({ height: 20 }), rect({ height: 20 })]
    const two = cells()
    const grid = yield* laidOut(
      Scene.Group({ layout: { direction: "grid", columns: 2, gap: 10 }, width: 210, children: two }),
    )
    // Each cell's content fills its cell across; the rows are as tall as their tallest cell.
    expect(two.map((cell) => grid.box(cell))).toEqual([
      { x: 0, y: 0, width: 100, height: 20 },
      { x: 110, y: 0, width: 100, height: 20 },
      { x: 0, y: 30, width: 100, height: 20 },
      { x: 110, y: 30, width: 100, height: 20 },
    ])
    const fitting = cells()
    const atLeast = yield* laidOut(
      Scene.Group({ layout: { direction: "grid", columns: { min: 100 }, gap: 10 }, width: 350, children: fitting }),
    )
    expect(fitting.map((cell) => atLeast.box(cell)?.x)).toEqual([0, 120, 240, 0])
  }).pipe(Effect.provide(services)),
)

it.effect("sizes a group by how far what's pinned in it reaches, and places a pinned root", () =>
  Effect.gen(function* () {
    const pinned = Scene.Group({ children: [rect({ at: { x: 50, y: 5 }, width: 10, height: 10 })] })
    const after = rect({ width: 10, height: 10 })
    const { box } = yield* laidOut(Scene.Group({ layout: { direction: "row" }, children: [pinned, after] }))
    expect(box(pinned)).toMatchObject({ width: 60, height: 15 })
    expect(box(after)?.x).toBe(60)

    const { loaded } = yield* skia()
    const root = Scene.Group({ at: { x: 30, y: 40 }, children: [rect({ width: 10, height: 10 })] })
    const laid = Layout.lay(Scene.Frame({ width: 400, height: 200, root }), loaded.fonts, new Map())
    expect(laid.frame.root.children[0]).toMatchObject({ _tag: "Group", translate: { x: 30, y: 40 } })
  }).pipe(Effect.provide(services)),
)

it.effect("centers a text's lines where it's centered, and pins text as wide as its lines by its textAlign", () =>
  Effect.gen(function* () {
    const text = (more: Partial<Scene.Text>) =>
      Scene.Text({ fontSize: 20, fill: "#FFFFFF", text: "one\ntwo three", ...more })
    // Pinned by its textAlign alone: its lines' middle is on the point, as SVG's text-anchor.
    const byLines = text({ at: { x: 200, y: 100 }, textAlign: "center" })
    // Pinned by its middle alone, or centered in its group, or in a centered column: lines centered.
    const byAnchor = text({ at: { x: 200, y: 100 }, anchor: { x: "center" } })
    const aligned = text({ align: "center" })
    const inColumn = text({})
    // Its own textAlign wins over where it's placed.
    const kept = text({ align: "center", textAlign: "start" })
    const { laid, box } = yield* laidOut(
      byLines,
      byAnchor,
      aligned,
      Scene.Group({ layout: { direction: "column", align: "center" }, width: 400, children: [inColumn] }),
      kept,
    )
    const middle = (node: Scene.Node) => {
      const at = box(node)
      return at === undefined ? undefined : at.x + at.width / 2
    }
    expect([middle(byLines), middle(byAnchor), middle(aligned), middle(inColumn)]).toEqual([200, 200, 200, 200])
    const drawn = laid.frame.root.children
    const group = drawn[3]
    const column = group?._tag === "Group" ? group.children[0] : undefined
    expect([drawn[0], drawn[1], drawn[2], column].map((node) => node?._tag === "Text" && node.anchor)).toEqual([
      "middle",
      "middle",
      "middle",
      "middle",
    ])
    expect(drawn[4]?._tag === "Text" && drawn[4].anchor).toBeUndefined()
  }).pipe(Effect.provide(services)),
)

it.effect("draws by zIndex, then in the view's order", () =>
  Effect.gen(function* () {
    const { look } = yield* skia()
    const over = (red: Partial<Scene.Rect>) =>
      look(
        Scene.Frame({
          width: 20,
          height: 20,
          root: Scene.Group({
            children: [
              rect({ width: 20, height: 20, fill: "#FF0000", ...red }),
              rect({ width: 20, height: 20, fill: "#00FF00" }),
            ],
          }),
        }),
      )
    expect((yield* over({})).at(10, 10)).toEqual([0, 255, 0])
    expect((yield* over({ zIndex: 1 })).at(10, 10)).toEqual([255, 0, 0])
  }).pipe(Effect.provide(services)),
)

it.effect("cuts text at maxLines with an ellipsis, and says what it lost", () =>
  Effect.gen(function* () {
    const text = Scene.Text({
      width: 100,
      fontSize: 20,
      maxLines: 1,
      fill: "#FFFFFF",
      text: "a line far too long for its box",
    })
    const { laid, found } = yield* laidOut(text)
    expect(found).toEqual([["cut", "r.0"]])
    expect(laid.findings[0]?.detail).toContain("far too long for its box")
    expect(laid.frame.root.children[0]).toMatchObject({ _tag: "Text", text: expect.stringMatching(/…$/) })
  }).pipe(Effect.provide(services)),
)

it.effect("says what has no say where it is, and an aspect its room couldn't keep", () =>
  Effect.gen(function* () {
    const ignored = yield* laidOut(rect({ grow: 1, width: 10, height: 10 }))
    expect(ignored.found).toEqual([["ignored", "r.0"]])
    const lost = yield* laidOut(
      Scene.Group({
        layout: { direction: "grid", columns: 1 },
        width: 100,
        height: 100,
        children: [rect({ aspect: 4, width: "fill", height: "fill" })],
      }),
    )
    expect(lost.found).toEqual([["aspectLost", "r.0.0"]])
    // A row places its children, so a pin in one is placed by the row, and said.
    const pinnedRect = rect({ at: { x: 5, y: 5 }, width: 10, height: 10 })
    const pinned = yield* laidOut(
      Scene.Group({ layout: { direction: "row" }, children: [rect({ width: 10, height: 10 }), pinnedRect] }),
    )
    expect(pinned.found).toEqual([["ignored", "r.0.1"]])
    expect(pinned.problems).toEqual([])
    expect(pinned.box(pinnedRect)).toMatchObject({ x: 10, y: 0 })
    const curve = Scene.TextPath({
      maxWidth: 50,
      fontSize: 20,
      fill: "#FFFFFF",
      path: { d: "M 0 0 L 300 0" },
      text: "a",
    })
    const curved = yield* laidOut(curve)
    expect(curved.found).toEqual([["ignored", "r.0"]])
    expect(curved.box(curve)?.width).toBe(300)
  }).pipe(Effect.provide(services)),
)

it.effect("fails what contradicts itself, naming the node and what to change", () =>
  Effect.gen(function* () {
    const row = (...children: ReadonlyArray<Scene.Node>) => Scene.Group({ layout: { direction: "row" }, children })
    expect((yield* laidOut(row(rect({ width: "fill", height: 10 })))).problems).toEqual([["GrowWithoutRoom", "r.0.0"]])
    expect((yield* laidOut(row(rect({ width: "50%", height: 10 })))).problems).toEqual([["ShareWithoutRoom", "r.0.0"]])
    expect((yield* laidOut(row(Scene.Group({ children: [rect({ width: "fill", height: 10 })] })))).problems).toEqual([
      ["FillWithoutRoom", "r.0.0.0"],
    ])
    expect(
      (yield* laidOut(
        row(Scene.Group({ layout: { direction: "grid", columns: 2 }, children: [rect({ height: 10 })] })),
      )).problems,
    ).toEqual([["GridWithoutWidth", "r.0.0"]])
  }).pipe(Effect.provide(services)),
)

/** A frame 400 by 200 whose root holds `children`, laid out with pictures of `sizes`. */
const laidWith = Effect.fnUntraced(function* (
  children: ReadonlyArray<Scene.Node>,
  sizes: ReadonlyMap<string, Scene.Viewport> = new Map(),
) {
  const { loaded } = yield* skia()
  const frame = Scene.Frame({ width: 400, height: 200, root: Scene.Group({ children }) })
  const laid = Layout.lay(frame, loaded.fonts, sizes)
  return { laid, box: (node: Scene.Node) => laid.boxes.get(node), found: laid.findings.map(({ kind }) => kind) }
})

it.effect("holds a side its aspect derives to its least and most, and says the aspect is lost", () =>
  Effect.gen(function* () {
    const square = rect({ width: 200, aspect: 1, maxHeight: 50 })
    const { box, found } = yield* laidWith([square])
    expect(box(square)).toEqual({ x: 0, y: 0, width: 200, height: 50 })
    expect(found).toContain("aspectLost")
  }).pipe(Effect.provide(services)),
)

it.effect("keeps a group's aspect when what it holds sizes it", () =>
  Effect.gen(function* () {
    const card = Scene.Group({ aspect: 2, children: [rect({ width: 100, height: 100 })] })
    const { box } = yield* laidWith([card])
    expect(box(card)).toEqual({ x: 0, y: 0, width: 200, height: 100 })
  }).pipe(Effect.provide(services)),
)

it.effect("gives what a grower its most holds leaves to the others that grow", () =>
  Effect.gen(function* () {
    const [one, two] = [rect({ grow: 1, maxWidth: 50 }), rect({ grow: 1 })]
    const row = Scene.Group({ width: 300, height: 50, layout: { direction: "row" }, children: [one, two] })
    const { box } = yield* laidWith([row])
    expect(box(one)?.width).toBe(50)
    expect(box(two)?.width).toBe(250)
  }).pipe(Effect.provide(services)),
)

it.effect("keeps the zIndex order of a texture's contents", () =>
  Effect.gen(function* () {
    const pixels = Scene.Pixels({
      source: "Print",
      width: 100,
      height: 100,
      inputs: [
        {
          name: "in",
          width: 100,
          height: 100,
          children: [rect({ fill: "#FF0000", zIndex: 1 }), rect({ fill: "#0000FF" })],
        },
      ],
    })
    const { laid } = yield* laidWith([pixels])
    const [drawn] = laid.frame.root.children
    if (drawn?._tag !== "Pixels") return expect.fail("the texture is drawn as pixels")
    expect(drawn.inputs?.[0]?.order).toEqual([1, 0])
  }).pipe(Effect.provide(services)),
)

it.effect("keeps the space between runs when maxLines cuts the text", () =>
  Effect.gen(function* () {
    const text = Scene.Text({
      text: "Hello world again",
      runs: [{ text: "Hello " }, { text: "world again", fill: "#FF0000" }],
      fontSize: 10,
      fill: "#FFFFFF",
      width: 65,
      maxLines: 1,
    })
    const { laid } = yield* laidWith([text])
    const [drawn] = laid.frame.root.children
    if (drawn?._tag !== "Text") return expect.fail("the text is drawn as text")
    expect(drawn.text).toBe("Hello world…")
  }).pipe(Effect.provide(services)),
)

it.effect("sizes a picture at its natural width by the aspect it's given", () =>
  Effect.gen(function* () {
    const image = Scene.Image({ asset: Scene.AssetId.make("a"), aspect: 2 })
    const { box } = yield* laidWith([image], new Map([["a", { width: 100, height: 100 }]]))
    expect(box(image)).toEqual({ x: 0, y: 0, width: 100, height: 50 })
  }).pipe(Effect.provide(services)),
)

it.effect("gives text the height a tight room holds it to", () =>
  Effect.gen(function* () {
    const label = Scene.Text({ text: "Hi", fontSize: 10, fill: "#FFFFFF" })
    const box = Scene.Group({
      width: 100,
      height: 100,
      layout: { direction: "overlap", fit: "expand" },
      children: [label],
    })
    const laid = yield* laidWith([box])
    expect(laid.box(label)?.height).toBe(100)
  }).pipe(Effect.provide(services)),
)

it.effect("places a leaf with effects where layout put it, in its group's coordinates", () =>
  Effect.gen(function* () {
    const { loaded } = yield* skia()
    const plain = rect({ at: { x: 50, y: 20 }, width: 10, height: 10 })
    const blurred = rect({ at: { x: 50, y: 20 }, width: 10, height: 10, blur: 1 })
    const places = [plain, blurred].map((node) => {
      const frame = Scene.Frame({ width: 400, height: 200, root: Scene.Group({ children: [node] }) })
      return Svg.layout(frame, loaded.fonts, new Map()).find((entry) => entry.node === "r.0")?.place
    })
    expect(places[1]).toEqual(places[0])
  }).pipe(Effect.provide(services)),
)

it.effect("clips to a box with corners of two radii", () =>
  Effect.gen(function* () {
    const { look } = yield* skia()
    const card = Scene.Group({
      width: 100,
      height: 100,
      radius: { x: 50, y: 5 },
      clip: "box",
      children: [rect({ width: "fill", height: "fill" })],
    })
    const seen = yield* look(Scene.Frame({ width: 100, height: 100, root: Scene.Group({ children: [card] }) }))
    expect(seen.at(5, 10)).toEqual([255, 255, 255])
  }).pipe(Effect.provide(services)),
)

it("stretches a turned arc into the ellipse its viewBox's stretch makes of it", () => {
  // A circle turned 45 degrees, stretched twice as wide: an ellipse along the axes, 200 by 100.
  const stretched = SvgPath.mapped("M100 0 A100 100 45 0 1 0 100", { scaleX: 2, scaleY: 1, moveX: 0, moveY: 0 })
  const [rx, ry, rotation] = (stretched.split("A")[1] ?? "").split(" ").map(Number)
  expect(rx).toBeCloseTo(200)
  expect(ry).toBeCloseTo(100)
  expect(Math.abs(Math.sin(((rotation ?? 0) * Math.PI) / 90))).toBeCloseTo(0)
})

it.effect("gives one that grows its share along its row, whatever width it says, and warns of the width", () =>
  Effect.gen(function* () {
    const [one, two] = [rect({ grow: 1, width: 20 }), rect({ grow: 1 })]
    const row = Scene.Group({ width: 300, height: 50, layout: { direction: "row" }, children: [one, two] })
    const { box, found } = yield* laidWith([row])
    expect(box(one)?.width).toBe(150)
    expect(box(two)?.width).toBe(150)
    expect(found).toContain("ignored")
  }).pipe(Effect.provide(services)),
)

it.effect("grows a path in a viewBox to its least, keeping its aspect", () =>
  Effect.gen(function* () {
    const art = Scene.Path({
      d: "M0 0 L100 100",
      viewBox: { x: 0, y: 0, width: 100, height: 100 },
      minWidth: 150,
      stroke: { color: "#FFFFFF", width: 1 },
    })
    const { box } = yield* laidWith([art])
    expect(box(art)).toEqual({ x: 0, y: 0, width: 150, height: 150 })
  }).pipe(Effect.provide(services)),
)

it("measures a path by where its curves and arcs reach, not by where their control points are", () => {
  // A cubic's control points reach 100 down; its curve only 75.
  expect(SvgPath.extent("M0 0 C 0 100 100 100 100 0")).toEqual({ left: 0, top: 0, right: 100, bottom: 75 })
  // Half a circle over its chord, turned: it reaches the circle's top, not its whole box.
  const half = SvgPath.extent("M10 50 A40 40 30 0 1 90 50")
  expect(half?.top).toBeCloseTo(10)
  expect(half?.bottom).toBeCloseTo(50)
  // A quadratic reaches half its control's height, and a smooth one reflects that control.
  expect(SvgPath.extent("M0 0 Q 50 100 100 0 T 200 0")).toEqual({ left: 0, top: -50, right: 200, bottom: 50 })
  for (const wrong of ["", "  ", "L0 0", "M0 0 L", "M0 0 A10 10 0 2 1 20 0", "M1e999 0", "M0 0 Z 5 5"]) {
    expect(SvgPath.isPathData(wrong), wrong).toBe(false)
    expect(SvgPath.extent(wrong), wrong).toBeUndefined()
  }
})

it.effect("sizes a path without a viewBox by where its curve reaches", () =>
  Effect.gen(function* () {
    const bump = Scene.Path({ d: "M0 0 C 0 100 100 100 100 0", stroke: { color: "#FFFFFF", width: 1 } })
    const { box } = yield* laidWith([bump])
    expect(box(bump)).toEqual({ x: 0, y: 0, width: 100, height: 75 })
  }).pipe(Effect.provide(services)),
)

it.effect("breaks a wrapping row as it places it: what's empty takes no gap", () =>
  Effect.gen(function* () {
    const [first, last] = [rect({ width: 40, height: 10 }), rect({ width: 40, height: 10 })]
    const row = Scene.Group({
      width: 90,
      layout: { direction: "row", wrap: true, gap: 10 },
      children: [first, Scene.Group({ children: [] }), last],
    })
    const { box } = yield* laidWith([row])
    expect(box(last)).toEqual({ x: 50, y: 0, width: 40, height: 10 })
  }).pipe(Effect.provide(services)),
)

it.effect("sizes a path in a viewBox at its natural width by the aspect it's given", () =>
  Effect.gen(function* () {
    const art = Scene.Path({
      d: "M0 0 L100 100",
      viewBox: { x: 0, y: 0, width: 100, height: 100 },
      aspect: 2,
      stroke: { color: "#FFFFFF", width: 1 },
    })
    const { box } = yield* laidWith([art])
    expect(box(art)).toEqual({ x: 0, y: 0, width: 100, height: 50 })
  }).pipe(Effect.provide(services)),
)

it.effect("centers a line its room or its least makes wider than it, as its group aligns it", () =>
  Effect.gen(function* () {
    const roomy = Scene.Text({ text: "Hi", fontSize: 10, fill: "#FFFFFF" })
    const least = Scene.Text({ text: "Hi", fontSize: 10, fill: "#FFFFFF", minWidth: 400 })
    const drawnOf = (label: Scene.Text, fit: "expand" | undefined) =>
      Effect.map(
        laidWith([
          Scene.Group({
            width: 400,
            height: 100,
            layout: { direction: "overlap", align: "center", ...(fit === undefined ? {} : { fit }) },
            children: [label],
          }),
        ]),
        ({ laid }) => {
          const [group] = laid.frame.root.children
          const [text] = group?._tag === "Group" ? group.children : []
          return text?._tag === "Text" ? { x: text.x, anchor: text.anchor } : undefined
        },
      )
    expect(yield* drawnOf(roomy, "expand")).toEqual({ x: 200, anchor: "middle" })
    expect(yield* drawnOf(least, undefined)).toEqual({ x: 200, anchor: "middle" })
  }).pipe(Effect.provide(services)),
)

it.effect("makes a row by baseline as high as what it places, what has no baseline at its top", () =>
  Effect.gen(function* () {
    const label = Scene.Text({ text: "Hi", fontSize: 10, fill: "#FFFFFF" })
    const block = rect({ width: 20, height: 20 })
    const row = Scene.Group({ layout: { direction: "row", align: "baseline" }, children: [label, block] })
    const { box } = yield* laidWith([row])
    expect(box(block)?.y).toBe(0)
    expect(box(row)?.height).toBe(20)
  }).pipe(Effect.provide(services)),
)

it.effect("fills across the inside its least gives a row, and stretches a grid's rows to it", () =>
  Effect.gen(function* () {
    const tall = rect({ width: 10, height: "fill" })
    const row = Scene.Group({
      minHeight: 100,
      layout: { direction: "row" },
      children: [rect({ width: 10, height: 10 }), tall],
    })
    const cell = rect({ height: "fill" })
    const grid = Scene.Group({
      width: 100,
      minHeight: 100,
      layout: { direction: "grid", columns: 1 },
      children: [cell, rect({ height: 10 })],
    })
    const { box } = yield* laidWith([row, grid])
    expect(box(tall)?.height).toBe(100)
    expect(box(cell)?.height).toBe(45)
  }).pipe(Effect.provide(services)),
)

it.effect("fills a group that only its least sizes", () =>
  Effect.gen(function* () {
    const ground = rect({ width: "fill", height: "fill" })
    const card = Scene.Group({ minWidth: 100, minHeight: 100, children: [ground] })
    const { box, laid } = yield* laidWith([card])
    expect(laid.errors).toEqual([])
    expect(box(ground)).toEqual({ x: 0, y: 0, width: 100, height: 100 })
  }).pipe(Effect.provide(services)),
)

it.effect("keeps a padding a spring overshoots below zero when another layout call merges", () =>
  Effect.gen(function* () {
    const View = Video.view({
      name: "Overshot",
      view: (h) =>
        h.group
          .row({ padding: { x: -1, y: 24 } })
          .row({ gap: 8 })
          .children(h.rect.geometry({ width: 10, height: 10 })),
    })
    const { scene } = yield* VideoUI.prerender(View, {}, { width: 100, height: 100 })
    expect(scene.root._tag === "Group" ? scene.root.layout : undefined).toEqual({
      direction: "row",
      padding: { x: 0, y: 24 },
      gap: 8,
    })
  }).pipe(Effect.provide(services)),
)

it.effect("sizes a group by what fills it along one axis, along the other", () =>
  Effect.gen(function* () {
    const band = rect({ width: "fill", height: 50 })
    const card = Scene.Group({ minWidth: 100, children: [band] })
    const { box, laid } = yield* laidWith([card])
    expect(laid.errors).toEqual([])
    expect(box(card)).toEqual({ x: 0, y: 0, width: 100, height: 50 })
    expect(box(band)).toEqual({ x: 0, y: 0, width: 100, height: 50 })
  }).pipe(Effect.provide(services)),
)

it.effect("says what runs past a group its most holds smaller than what it places", () =>
  Effect.gen(function* () {
    const wide = rect({ width: 200, height: 50 })
    const card = Scene.Group({ maxWidth: 100, children: [wide] })
    const { box, found } = yield* laidWith([card])
    expect(box(card)?.width).toBe(100)
    expect(found).toContain("overflow")
  }).pipe(Effect.provide(services)),
)

it.effect("lays what Video.sized draws out at its size, though it's sized again after", () =>
  Effect.gen(function* () {
    const { loaded } = yield* skia()
    const Fills = Video.view({
      name: "Fills",
      reads: { size: Video.Size },
      view: (h) =>
        h.group(
          h.rect.key("fill").geometry({ width: "fill", height: "fill" }),
          h.rect.key("read").geometry({ width: h.reads.size.width, height: 1 }),
        ),
    })
    const Wide = Video.view({
      name: "Wide",
      view: (h) => h.group(Video.sized(h, { width: 20, height: 24 }, () => Fills(h, {})).geometry({ width: 30 })),
    })
    const { scene } = yield* VideoUI.prerender(Wide, {}, { width: 40, height: 24 })
    const keyed = (node: Scene.Node, key: string): Scene.Node | undefined =>
      node.key === key
        ? node
        : node._tag === "Group"
          ? node.children.map((child) => keyed(child, key)).find((found) => found !== undefined)
          : undefined
    const laid = Layout.lay(scene, loaded.fonts, new Map())
    const width = (key: string) => {
      const node = keyed(scene.root, key)
      return node === undefined ? undefined : laid.boxes.get(node)?.width
    }
    expect([width("fill"), width("read")]).toEqual([20, 20])
  }).pipe(Effect.provide(services)),
)

it.effect("grows a label along its row without squeezing the other children of its column", () =>
  Effect.gen(function* () {
    const { loaded } = yield* skia()
    const build = (grow: boolean, columnWidth?: "fill") => {
      const items = Array.from({ length: 10 }, (_, k) =>
        Scene.Group({
          layout: { direction: "column", gap: 2 },
          children: [
            Scene.Text({ fontSize: 30, fill: "#FFFFFF", text: `item ${k + 1}` }),
            Scene.Text({ fontSize: 24, fill: "#9A9A9A", text: `what item ${k + 1} does` }),
          ],
        }),
      )
      const list = Scene.Group({ layout: { direction: "column", gap: 12 }, children: items })
      const note = Scene.Text({
        fontSize: 30,
        fill: "#FF6B5B",
        text: "a note in a row, its label set to grow",
        ...(grow ? { grow: 1 } : {}),
      })
      const noteRow = Scene.Group({
        width: "fill",
        layout: { direction: "row", gap: 14 },
        children: [Scene.Text({ fontSize: 30, fill: "#FF6B5B", text: "!" }), note],
      })
      const outer = Scene.Group({
        ...(columnWidth === undefined ? {} : { width: columnWidth }),
        layout: { direction: "column", gap: 30 },
        children: [list, noteRow],
      })
      const frame = Scene.Frame({
        width: 1920,
        height: 1080,
        root: Scene.Group({
          width: "fill",
          height: "fill",
          layout: { direction: "overlap", padding: { x: 96, y: 100 } },
          children: [outer],
        }),
      })
      const laid = Layout.lay(frame, loaded.fonts, new Map())
      const [first] = items
      if (first === undefined) throw new Error("expected first item")
      return { laid, outer, list, first, noteRow, note }
    }

    // With a column filling the frame's width, grow gives the exact same heights as without it.
    const plain = build(false, "fill")
    const grown = build(true, "fill")
    expect(grown.laid.errors).toEqual([])
    expect(grown.laid.findings).toEqual([])
    expect(grown.laid.boxes.get(grown.outer)?.height).toBeCloseTo(plain.laid.boxes.get(plain.outer)?.height ?? 0, 5)
    expect(grown.laid.boxes.get(grown.list)?.height).toBeCloseTo(plain.laid.boxes.get(plain.list)?.height ?? 0, 5)
    expect(grown.laid.boxes.get(grown.first)?.height).toBeCloseTo(plain.laid.boxes.get(plain.first)?.height ?? 0, 5)
    expect(grown.laid.boxes.get(grown.noteRow)?.height).toBeCloseTo(plain.laid.boxes.get(plain.noteRow)?.height ?? 0, 5)
    expect(grown.laid.boxes.get(grown.note)?.width).toBeGreaterThan(plain.laid.boxes.get(plain.note)?.width ?? 0)

    // Without a width on the outer column either, the filling row still doesn't collapse its growing label.
    const unsized = build(true)
    expect(unsized.laid.errors).toEqual([])
    expect(unsized.laid.findings).toEqual([])
    expect(unsized.laid.boxes.get(unsized.outer)?.height).toBeCloseTo(plain.laid.boxes.get(plain.outer)?.height ?? 0, 5)
    expect(unsized.laid.boxes.get(unsized.first)?.height).toBeCloseTo(plain.laid.boxes.get(plain.first)?.height ?? 0, 5)

    // A filling row with a growing shape inside an unsized column still lays out without errors.
    const bar = rect({ grow: 1, height: 20 })
    const shaped = yield* laidOut(
      Scene.Group({
        layout: { direction: "column", gap: 10 },
        children: [
          rect({ width: 300, height: 40 }),
          Scene.Group({
            width: "fill",
            layout: { direction: "row", gap: 10 },
            children: [rect({ width: 40, height: 20 }), bar],
          }),
        ],
      }),
    )
    expect(shaped.problems).toEqual([])
    expect(shaped.box(bar)?.width).toBe(250)

    // A row with no width of its own still fails GrowWithoutRoom when a child grows.
    const broken = yield* laidOut(
      Scene.Group({
        width: "fill",
        layout: { direction: "column" },
        children: [
          Scene.Group({
            layout: { direction: "row" },
            children: [Scene.Text({ grow: 1, fontSize: 20, fill: "#FFFFFF", text: "no width" })],
          }),
        ],
      }),
    )
    expect(broken.problems).toEqual([["GrowWithoutRoom", "r.0.0.0"]])
  }).pipe(Effect.provide(services)),
)
