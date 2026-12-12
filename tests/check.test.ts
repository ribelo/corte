import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Schema } from "effect"
import { Assets, Composition, Film, Pixels, Scene, Video } from "corte-video"
import { assets, inter } from "../examples/hello-video/settings.ts"
import * as Check from "../packages/cli/src/reading/check.ts"
import { services, skiaOver, withCache } from "./support.ts"

// `corte check` builds every frame's Scene IR, draws nothing, and names everything a render would
// stop at: what a frame draws that the composition doesn't declare, and the frames that don't build.

const Wave = Assets.image("Wave", new URL("../examples/showcase/assets/wave.png", import.meta.url))
const Mono = Assets.font("Mono", new URL("./fixtures/JetBrainsMono-Medium.ttf", import.meta.url))
const Bungee = Assets.font("Bungee", new URL("../examples/turbina/assets/fonts/Bungee-Regular.ttf", import.meta.url))
const VT = Assets.font("VT", new URL("../examples/cuadro/assets/fonts/VT323-Regular.ttf", import.meta.url))
const Stripes = Pixels.source("Stripes", { params: Schema.Struct({}), draw: ({ rgba }) => rgba.fill(255) })
const Glow = Pixels.filter("Glow", { params: Schema.Struct({}), draw: () => {} })

const Busy = Video.view({
  name: "Busy",
  reads: { time: Video.Time },
  view: (h) => {
    const { frame } = h.reads.time
    if (frame === 7) throw new Error("The pen ran dry")
    return h.group(
      h.label
        .geometry({ at: { x: 0, y: 10 }, anchor: { y: "baseline" } })
        .style({ font: Mono })
        .children("code"),
      frame < 5 ? h.image.source(Wave).geometry({ at: { x: 0, y: 0 }, width: 10, height: 10 }) : null,
      // corte's own filters are always declared; a film's own is declared in assets.sources.
      h.layer
        .geometry({ at: { x: 0, y: 0 }, width: 10, height: 10 })
        .style({ filters: [Scene.Filter.Grain({ amount: 0.1 }), Glow.with({})] })
        .children(h.pixels.source(Stripes.with({})).geometry({ at: { x: 0, y: 0 }, width: 10, height: 10 })),
    )
  },
})

const prepare = (declared: Assets.Options) =>
  Composition.prepare(
    Film.composition({
      video: { width: 80, height: 40, fps: 10 },
      assets: declared,
      timeline: () => Film.shot(Busy, Effect.sleep("1 second")),
    }),
  )

describe("corte check", () => {
  it.effect("names each undeclared font, image, filter and source once, and each frame that fails", () =>
    Effect.gen(function* () {
      const report = yield* Check.check(yield* prepare(assets))
      expect(report.frames).toBe(10)
      expect(
        report.undeclared.map(({ kind, key, firstFrame, lastFrame, frames }) => [
          kind,
          key,
          firstFrame,
          lastFrame,
          frames,
        ]),
      ).toEqual([
        ["font", "Mono", 0, 9, 9],
        ["image", "Wave", 0, 4, 5],
        ["filter", "Glow", 0, 9, 9],
        ["source", "Stripes", 0, 9, 9],
      ])
      expect(report.undeclared[2]?.message).toBe(
        'Filter "Glow" isn\'t declared: add the filter it names to assets.sources',
      )
      expect(report.undeclared[1]?.message).toBe(
        'Image "Wave" isn\'t declared: add the value Assets.image("Wave", …) makes to assets.images',
      )
      expect(report.broken).toHaveLength(1)
      expect(report.broken[0]).toMatchObject({ firstFrame: 7, frames: 1 })
      expect(report.broken[0]?.message).toContain("The pen ran dry")
    }).pipe(Effect.provide(services)),
  )

  it.effect("names text that needs a font when the film declares none, and nothing in a film without text", () =>
    Effect.gen(function* () {
      const Titled = (title: boolean, clipped = false) =>
        Video.view({
          name: "Titled",
          view: (h) =>
            h.group(
              h.rect.geometry({ at: { x: 0, y: 0 }, width: 80, height: 40 }).style({ fill: "#0000FF" }),
              title
                ? clipped
                  ? h.group
                      .style({ clip: { x: 0, y: 0, width: 80, height: 40 } })
                      .children(h.label.geometry({ at: { x: 10, y: 20 }, anchor: { y: "baseline" } }).children("Hi"))
                  : h.label.geometry({ at: { x: 0, y: 20 }, anchor: { y: "baseline" } }).children("Hi")
                : null,
            ),
        })
      const checked = (title: boolean, clipped = false) =>
        Composition.prepare(
          Film.composition({
            video: { width: 80, height: 40, fps: 10 },
            timeline: () => Film.shot(Titled(title, clipped), Effect.sleep("1 second")),
          }),
        ).pipe(Effect.flatMap((prepared) => Check.check(prepared)))
      const titled = yield* checked(true)
      expect(titled.undeclared).toEqual([])
      expect(titled.picture.map(({ code, node, text, frames }) => [code, node, text, frames])).toEqual([
        ["text_without_font", "r.1", "Hi", 10],
      ])
      expect(titled.picture[0]?.message).toBe(
        `Text "Hi" at r.1 has no font: assets.fonts declares none, and Google's Inter, which it would be set in, didn't download. Connect once to download Inter, or declare a font`,
      )
      // In a clip too, where text with no font measures nothing and has no box.
      const clipped = yield* checked(true, true)
      expect(clipped.picture.map(({ code, node, text }) => [code, node, text])).toEqual([
        ["text_without_font", "r.1.0", "Hi"],
      ])
      const plain = yield* checked(false)
      expect([plain.undeclared, plain.broken, plain.picture]).toEqual([[], [], []])
      // Text in a mask the clip around it hides shows nothing, but a render still sets it: with no
      // font, the frame is broken, as rendering it fails.
      const Hidden = Video.view({
        name: "Hidden",
        view: (h) =>
          h.group
            .style({ clip: { x: 0, y: 0, width: 40, height: 40 } })
            .children(
              h.mask(h.label.geometry({ at: { x: 1000, y: 20 }, anchor: { y: "baseline" } }).children("Hi")),
              h.rect.geometry({ at: { x: 0, y: 0 }, width: 40, height: 40 }).style({ fill: "#0000FF" }),
            ),
      })
      const hidden = yield* Composition.prepare(
        Film.composition({
          video: { width: 80, height: 40, fps: 10 },
          timeline: () => Film.shot(Hidden, Effect.sleep("1 second")),
        }),
      ).pipe(Effect.flatMap((prepared) => Check.check(prepared)))
      expect(hidden.picture).toEqual([])
      expect(hidden.broken.map(({ firstFrame, frames }) => [firstFrame, frames])).toEqual([[0, 10]])
      expect(hidden.broken[0]?.message).toMatch(/^Text "Hi" at r~0 in frame 0 has no font: /)

      const Nested = Video.view({
        name: "Nested",
        view: (h) =>
          h.layer.children(
            h.pixels
              .source(Stripes.with({}))
              .geometry({ width: 80, height: 40 })
              .children(h.texture.name("title").geometry({ width: 80, height: 40 }).children(Hidden(h, {}))),
          ),
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 80, height: 40, fps: 10 },
          assets: { sources: [Stripes] },
          timeline: () => Film.shot(Nested, Effect.sleep("1 second")),
        }),
      )
      const nested = yield* Check.check(prepared)
      const frame = Composition.FrameIndex.make(0)
      const { canvas } = yield* skiaOver(prepared.assets)
      const failure = yield* Effect.flip(canvas.rgba(yield* prepared.sceneAt(frame)))
      if (failure._tag !== "TextWithoutFontError") return yield* Effect.die(failure)
      expect(failure.node).toContain(":0.")
      expect(nested.picture).toEqual([])
      expect(nested.broken).toMatchObject([{ firstFrame: 0, frames: 10, message: failure.inFrame(frame).message }])
    }).pipe(withCache, Effect.scoped, Effect.provide(services)),
  )

  it.effect("finds nothing once all of it is declared", () =>
    Effect.gen(function* () {
      const declared = { fonts: [...(assets.fonts ?? []), Mono], images: [Wave], sources: [Stripes, Glow] }
      const report = yield* Check.check(yield* prepare(declared))
      expect(report.undeclared).toEqual([])
      expect(report.broken.map(({ firstFrame }) => firstFrame)).toEqual([7])
    }).pipe(Effect.provide(services)),
  )

  it.effect(
    "names text and stacks that don't fit their boxes, and text cut by the frame's edge, until they're fixed",
    () =>
      Effect.gen(function* () {
        const Poster = (fixed: boolean) =>
          Video.view({
            name: "Poster",
            reads: { time: Video.Time },
            view: (h) => {
              const { frame } = h.reads.time
              // From frame 5 to 14, a title too long for its box, in a scaled group.
              const title =
                frame >= 5 && frame < 15 && !fixed
                  ? "A title much too long for this box, which keeps going and going on"
                  : "A title"
              return h.group(
                h.group
                  .geometry({ at: { x: 20, y: 10 } })
                  .style({ transform: { origin: { x: 0, y: 0 }, scale: 1.5 } })
                  .children(
                    h.group
                      .column()
                      .geometry({ width: 120, height: 40 })
                      .children(
                        h.label
                          .geometry({ maxHeight: 40 })
                          .style({ fontSize: 16, fill: "#FFFFFF", minFontSize: 12 })
                          .children(title),
                      ),
                  ),
                // A label wrapped to fit, and one that enters across the left edge: nothing to report.
                h.label
                  .geometry({ at: { x: 20, y: 120 }, anchor: { y: "baseline" }, maxWidth: 120 })
                  .style({ fontSize: 14, fill: "#FFFFFF" })
                  .children("Wrapped, as it should be, inside the frame"),
                h.label
                  .geometry({ at: { x: -150 + frame * 12, y: 160 }, anchor: { y: "baseline" } })
                  .style({ fontSize: 14, fill: "#FFFFFF" })
                  .children("Coming in"),
                // One that holds still inside the frame, but nearer its edge than the safe area allows.
                h.label
                  .geometry({ at: { x: fixed ? 30 : 4, y: 60 }, anchor: { y: "baseline" } })
                  .style({ fontSize: 12, fill: "#FFFFFF" })
                  .children("Near the edge"),
                // One that holds still past the right edge.
                h.label
                  .geometry({ at: { x: fixed ? 200 : 280, y: 100 }, anchor: { y: "baseline" } })
                  .style({ fontSize: 14, fill: "#FFFFFF" })
                  .children("Cut off"),
                // One whose words are inside the safe area, with only its box's padding past it.
                h.group
                  .geometry({ at: { x: 12, y: 140 }, anchor: { y: "baseline" } })
                  .overlap({ padding: { x: 8, y: 4 } })
                  .style({ fill: "#AA00AA" })
                  .children(h.label.style({ fontSize: 12, fill: "#FFFFFF" }).children("Tagged")),
              )
            },
          })
        const checked = (fixed: boolean) =>
          Composition.prepare(
            Film.composition({
              video: { width: 320, height: 180, fps: 10 },
              assets,
              timeline: () => Film.shot(Poster(fixed), Effect.sleep("2 seconds")),
            }),
          ).pipe(Effect.flatMap((prepared) => Check.check(prepared, { safeArea: 0.05 })))

        const { picture } = yield* checked(false)
        expect(
          picture.map(({ code, severity, text, firstFrame, lastFrame, frames }) => [
            code,
            severity,
            text,
            firstFrame,
            lastFrame,
            frames,
          ]),
        ).toEqual([
          ["text_off_safe_area", "warning", "Near the edge", 0, 19, 20],
          ["text_off_frame", "warning", "Cut off", 0, 19, 20],
          ["text_overflow", "error", "A title much too long for this box, which keeps going and going on", 5, 14, 10],
        ])
        const overflow = picture.find(({ code }) => code === "text_overflow")
        expect(overflow?.message).toContain("lines at 12 px are")
        expect(overflow?.message).toContain("past the 40 it has")
        // Measured where the scaled group draws its lines: from 20, 10 in the frame, 1.5 times as big.
        expect(overflow?.box.left).toBeCloseTo(20, 0)
        expect(overflow?.box.right).toBeLessThanOrEqual(20 + 120 * 1.5 + 1)
        expect(overflow?.box.bottom).toBeGreaterThan(10 + 40 * 1.5)
        expect(picture.find(({ code }) => code === "text_off_frame")?.message).toMatch(
          /^Text "Cut off" at r\.[\d.]+ runs past the frame's right by \d+ px/,
        )

        // Fixed, the same check finds nothing.
        expect((yield* checked(true)).picture).toEqual([])
      }).pipe(Effect.provide(services)),
  )

  it.effect("names each font's missing characters apart when a text changes font", () =>
    Effect.gen(function* () {
      // Bungee has "→" and not "№", VT323 the other way round.
      const Switch = Video.view({
        name: "Switch",
        reads: { time: Video.Time },
        view: (h) =>
          h.label
            .geometry({ at: { x: 20, y: 60 }, anchor: { y: "baseline" } })
            .style({ fontSize: 20, fill: "#FFFFFF", font: h.reads.time.frame < 2 ? Bungee : VT })
            .children("→№"),
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 320, height: 180, fps: 10 },
          assets: { fonts: [...(assets.fonts ?? []), Bungee, VT] },
          timeline: () => Film.shot(Switch, Effect.sleep("0.4 seconds")),
        }),
      )
      const { picture } = yield* Check.check(prepared)
      expect(picture.map(({ code, missing, firstFrame, frames }) => [code, missing, firstFrame, frames])).toEqual([
        ["text_missing_glyphs", ["№"], 0, 2],
        ["text_missing_glyphs", ["→"], 2, 2],
      ])
    }).pipe(Effect.provide(services)),
  )

  it("reads --safe-area as one share for every edge, or four in CSS's order", () => {
    const decode = Schema.decodeUnknownSync(Check.SafeAreaText)
    expect(decode("0.05")).toEqual({ top: 0.05, right: 0.05, bottom: 0.05, left: 0.05 })
    expect(decode("0.15,0.18,0.35,0.11")).toEqual({ top: 0.15, right: 0.18, bottom: 0.35, left: 0.11 })
    expect(() => decode("0.5")).toThrow(/from 0 to 0\.45/)
    expect(() => decode("0.1,0.2")).toThrow(/one share for every edge/)
  })

  it.effect("names characters a text's font has no glyph for, once for the text wherever it moves in the tree", () =>
    Effect.gen(function* () {
      const Tick = (fixed: boolean, curved = false) =>
        Video.view({
          name: "Tick",
          reads: { time: Video.Time },
          view: (h) =>
            h.group(
              // Something before it from frame 5 moves it from r.0 to r.1 in the tree.
              h.reads.time.frame >= 5 ? h.rect.geometry({ at: { x: 0, y: 0 }, width: 4, height: 4 }) : null,
              h.label
                .style({ fontSize: 20, fill: "#FFFFFF", font: Bungee })
                .geometry(
                  curved
                    ? { at: { x: 20, y: 60 }, path: { d: "M 0 0 Q 100 -40 200 0" } }
                    : { at: { x: 20, y: 60 }, anchor: { y: "baseline" } },
                )
                .children(fixed ? "Done!" : "Done ✓"),
            ),
        })
      const checked = (fixed: boolean, curved = false) =>
        Composition.prepare(
          Film.composition({
            video: { width: 320, height: 180, fps: 10 },
            assets: { fonts: [...(assets.fonts ?? []), Bungee] },
            timeline: () => Film.shot(Tick(fixed, curved), Effect.sleep("1 second")),
          }),
        ).pipe(Effect.flatMap((prepared) => Check.check(prepared)))
      const { picture } = yield* checked(false)
      expect(picture.map(({ code, firstFrame, lastFrame, frames }) => [code, firstFrame, lastFrame, frames])).toEqual([
        ["text_missing_glyphs", 0, 9, 10],
      ])
      expect(picture[0]?.message).toMatch(/^Text "Done ✓" at r\.\d has "✓", which its font lacks/)
      expect((yield* checked(true)).picture).toEqual([])
      // Along a curve, the same.
      expect((yield* checked(false, true)).picture.map(({ code }) => code)).toEqual(["text_missing_glyphs"])
      expect((yield* checked(true, true)).picture).toEqual([])
    }).pipe(Effect.provide(services)),
  )

  it.effect("names text cut by the edge of the texture a source draws it from", () =>
    Effect.gen(function* () {
      // A title drawn to a 100×40 texture, which a source then puts on the frame as it likes.
      const Screen = (fixed: boolean, hidden = false) =>
        Video.view({
          name: "Screen",
          view: (h) =>
            h.group
              .style({ clip: hidden ? { x: 0, y: 0, width: 10, height: 10 } : { x: 0, y: 0, width: 320, height: 180 } })
              .children(
                h.pixels
                  .source(Stripes.with({}))
                  .geometry(
                    hidden
                      ? { at: { x: 100, y: 100 }, width: 100, height: 50 }
                      : { at: { x: 0, y: 0 }, width: 320, height: 180 },
                  )
                  .children(
                    h.texture
                      .name("title")
                      .geometry({ width: 100, height: 40 })
                      .children(
                        h.label
                          .geometry({ at: { x: 4, y: 24 }, anchor: { y: "baseline" } })
                          .style({ fontSize: fixed ? 7 : 24, fill: "#FFFFFF" })
                          .children("THE LAST LIGHTHOUSE"),
                      ),
                  ),
              ),
        })
      const checked = (fixed: boolean, hidden = false) =>
        Composition.prepare(
          Film.composition({
            video: { width: 320, height: 180, fps: 10 },
            assets: { ...assets, sources: [Stripes] },
            timeline: () => Film.shot(Screen(fixed, hidden), Effect.sleep("1 second")),
          }),
        ).pipe(Effect.flatMap((prepared) => Check.check(prepared, { safeArea: 0.05 })))

      const { picture } = yield* checked(false)
      expect(picture.map(({ code, node, within }) => [code, node, within])).toEqual([
        ["text_off_texture", "r.0:0.0", { left: 0, top: 0, right: 100, bottom: 40 }],
      ])
      expect(picture[0]?.message).toMatch(
        /^Text "THE LAST LIGHTHOUSE" at r\.0:0\.0, in texture "title" \(100×40\) of the pixels at r\.0, runs past its right by \d+ px/,
      )
      expect((yield* checked(true)).picture).toEqual([])
      // Its pixels hidden whole by a clip around them: nothing of the texture shows.
      expect((yield* checked(false, true)).picture).toEqual([])
    }).pipe(Effect.provide(services)),
  )

  it.effect(
    "lays a view out from its texture's size, and names a text placed for the frame wholly outside the texture",
    () =>
      Effect.gen(function* () {
        // From Video.Size inside the texture, which is the texture's 100×40.
        const Caption = Video.view({
          name: "Caption",
          reads: { size: Video.Size },
          view: (h) => {
            const { width, height } = h.reads.size
            return h.label
              .geometry({ at: { x: width / 2, y: height * 0.9 }, anchor: { x: "center", y: "baseline" } })
              .style({ fontSize: height / 10, fill: "#FFFFFF", textAlign: "center" })
              .children("hi")
          },
        })
        // Placed by hand for the 320×180 frame.
        const Placed = Video.view({
          name: "Placed",
          view: (h) =>
            h.label
              .geometry({ at: { x: 160, y: 162 }, anchor: { x: "center", y: "baseline" } })
              .style({ fontSize: 18, fill: "#FFFFFF", textAlign: "center" })
              .children("hi"),
        })
        const Screen = (inside: typeof Caption | typeof Placed) =>
          Video.view({
            name: "Screen",
            view: (h) =>
              h.pixels
                .source(Stripes.with({}))
                .geometry({ at: { x: 0, y: 0 }, width: 320, height: 180 })
                .children(h.texture.name("screen").geometry({ width: 100, height: 40 }).children(inside(h, {}))),
          })
        const checked = (inside: typeof Caption | typeof Placed) =>
          Composition.prepare(
            Film.composition({
              video: { width: 320, height: 180, fps: 10 },
              assets: { ...assets, sources: [Stripes] },
              timeline: () => Film.shot(Screen(inside), Effect.sleep("1 second")),
            }),
          ).pipe(Effect.flatMap((prepared) => Check.check(prepared)))
        expect((yield* checked(Caption)).picture).toEqual([])
        // At (160, 162), past the 100×40 texture.
        const { picture } = yield* checked(Placed)
        // From the first frame, seen to hold still at the second.
        expect(picture.map(({ code, firstFrame, frames }) => [code, firstFrame, frames])).toEqual([
          ["text_off_texture", 0, 10],
        ])
        expect(picture[0]?.message).toMatch(/lies wholly outside it, so it doesn't show: .*own 100×40 pixels/)

        // What a texture holds is laid out at its size, under its key, so neither can change after it.
        const Resized = Video.view({
          name: "Resized",
          view: (h) => {
            const screen = h.texture
              .key("s")
              .name("screen")
              .geometry({ width: 100, height: 40 })
              .children(Caption(h, {}))
            // @ts-expect-error a texture's size and key are given before its children
            void screen.key("t")
            // Nor after what hands the texture back: a new name, a prop, more children.
            // @ts-expect-error a texture's size and key are given before its children
            void screen.name("other").prop("corte/note", 1).children(h.group()).geometry({ width: 1, height: 1 })
            // @ts-expect-error a texture's size and key are given before its children
            return screen.geometry({ width: 320, height: 180 })
          },
        })
        expect(Resized).toBeDefined()
      }).pipe(Effect.provide(services)),
  )

  it.effect(
    "names missing characters once for a counter whose text changes each frame, and two texts that say the same apart",
    () =>
      Effect.gen(function* () {
        const Counter = Video.view({
          name: "Counter",
          reads: { time: Video.Time },
          view: (h) =>
            h.group(
              h.label
                .geometry({ at: { x: 20, y: 60 }, anchor: { y: "baseline" } })
                .style({ fontSize: 20, fill: "#FFFFFF", font: Bungee })
                .children(`${h.reads.time.frame} ✓`),
              // Two of the same text, both past the frame's right.
              h.label
                .geometry({ at: { x: 300, y: 100 }, anchor: { y: "baseline" } })
                .style({ fontSize: 30, fill: "#FFFFFF" })
                .children("GO GO"),
              h.label
                .geometry({ at: { x: 300, y: 150 }, anchor: { y: "baseline" } })
                .style({ fontSize: 30, fill: "#FFFFFF" })
                .children("GO GO"),
              // And one past the bottom, which wrapping wouldn't bring in.
              h.label
                .geometry({ at: { x: 20, y: 190 }, anchor: { y: "baseline" } })
                .style({ fontSize: 30, fill: "#FFFFFF" })
                .children("low"),
            ),
        })
        const { picture } = yield* Composition.prepare(
          Film.composition({
            video: { width: 320, height: 180, fps: 10 },
            assets: { fonts: [...(assets.fonts ?? []), Bungee] },
            timeline: () => Film.shot(Counter, Effect.sleep("1 second")),
          }),
        ).pipe(Effect.flatMap((prepared) => Check.check(prepared)))
        expect(picture.map(({ code, node, frames }) => [code, node, frames])).toEqual([
          ["text_missing_glyphs", "r.0", 10],
          ["text_off_frame", "r.1", 10],
          ["text_off_frame", "r.2", 10],
          ["text_off_frame", "r.3", 10],
        ])
        expect(picture[0]?.missing).toEqual(["✓"])
        expect(picture[1]?.message).toMatch(
          /runs past the frame's right by \d+ px: move it in, or wrap it with maxWidth$/,
        )
        expect(picture[3]?.message).toMatch(/runs past the frame's bottom by \d+ px: move it in, or make it smaller$/)
      }).pipe(Effect.provide(services)),
  )

  it.effect("names an SVG whose text asks for a font the composition doesn't have", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const bungee = new URL("../examples/turbina/assets/fonts/Bungee-Regular.ttf", import.meta.url)
      let files = 0
      // `font` is how the text names its family: an attribute, a `style`, or a `<style>` sheet.
      const checked = Effect.fnUntraced(function* (
        font: string,
        fonts: Assets.Options["fonts"] = [],
        copies = 1,
        shown = "onda",
        // A namespace's prefix for its elements, `ns0` for `<ns0:svg>`.
        namespace?: string,
      ) {
        const prefix = namespace === undefined ? "" : `${namespace}:`
        const declared = namespace === undefined ? "xmlns" : `xmlns:${namespace}`
        const file = `${directory}/${files++}.svg`
        const [sheet, attributes] = font.startsWith("text{")
          ? [`<style>${font}</style>`, ""]
          : font.startsWith("<")
            ? [font, 'font-family="Inter"']
            : ["", font]
        yield* fs.writeFileString(
          file,
          `<${prefix}svg ${declared}="http://www.w3.org/2000/svg" width="200" height="60">${sheet}` +
            `<${prefix}text x="10" y="40" ${attributes} font-size="30">${shown}</${prefix}text></${prefix}svg>`,
        )
        const Logo = Assets.image("Logo", file)
        const Card = Video.view({
          name: "Card",
          view: (h) =>
            h.group(
              ...Array.from({ length: copies }, (_, copy) =>
                h.image.source(Logo).geometry({ at: { x: 20, y: 20 + copy * 70 }, width: 200, height: 60 }),
              ),
            ),
        })
        // Under a key that isn't the face's own name: the SVG falls back to the face, Inter.
        const prepared = yield* Composition.prepare(
          Film.composition({
            video: { width: 320, height: 180, fps: 10 },
            assets: { fonts: [Assets.font("Body", inter), ...(fonts ?? [])], images: [Logo] },
            timeline: () => Film.shot(Card, Effect.sleep("1 second")),
          }),
        )
        const drawing = prepared.assets.images.get(Scene.AssetId.make("Logo"))
        return {
          picture: (yield* Check.check(prepared)).picture,
          content: drawing?.type === "image/svg+xml" ? drawing.drawing.content : "",
        }
      })
      const { picture, content: inInter } = yield* checked('font-family="Arial, sans-serif"')
      expect(picture.map(({ code, node, frames, asset, missing }) => [code, node, frames, asset, missing])).toEqual([
        ["svg_font_missing", "r.0", 10, "Logo", ["Arial"]],
      ])
      expect(picture[0]?.message).toBe(
        'Image "Logo" at r.0 sets text in "Arial", which none of assets.fonts is, so it\'s drawn in "Inter" instead: declare a font by that name in assets.fonts, its own file (Assets.font("Arial", file)) or a Google face with its metrics ({ name: "Arial" }), or export the SVG\'s text as paths',
      )
      // Drawn twice, it's one finding: the fault is the image's.
      expect((yield* checked('font-family="Arial"', [], 2)).picture.map(({ frames }) => frames)).toEqual([10])
      // A face it has, by the name its file gives it, or only a generic family: nothing to say.
      expect((yield* checked('font-family="Inter"')).picture).toEqual([])
      expect((yield* checked('font-family="sans-serif"')).picture).toEqual([])
      // Text in an element with a namespace's prefix, as Python's ElementTree writes it, asks too.
      expect(
        (yield* checked('font-family="Arial"', [], 1, "onda", "ns0")).picture.map(({ missing }) => missing),
      ).toEqual([["Arial"]])
      // A keyword that says where the family comes from names no font.
      for (const keyword of ['font-family="inherit"', `style="font-family: initial"`, "text{font-family:unset}"]) {
        expect((yield* checked(keyword)).picture).toEqual([])
      }
      // Quoted in CSS, as editors write it, and in the `font` shorthand.
      for (const font of [
        `style="font-family:'Arial'"`,
        `style="font-family:&quot;Arial&quot;;fill:#000"`,
        'text{font-family:"Arial", sans-serif}',
        `style="font:italic 30px/1.2 'Arial', sans-serif"`,
        // A weight is a bare number, the size a length or a keyword.
        `style="font:italic 400 30px Arial"`,
        `style="font:small-caps bold large Arial"`,
      ]) {
        expect((yield* checked(font)).picture.map(({ missing }) => missing)).toEqual([["Arial"]])
      }
      // A font declared under the name it asks for draws it, here in another face.
      const stood = yield* checked('font-family="Arial, sans-serif"', [Assets.font("Arial", bungee)])
      expect(stood.picture).toEqual([])
      expect(stood.content).not.toBe(inInter)
      // So in the shorthand, past its style and weight: Bungee has neither, so it draws the same.
      const shorthand = yield* checked(`style="font:italic 400 30px Arial"`, [Assets.font("Arial", bungee)])
      expect(shorthand.picture).toEqual([])
      expect(shorthand.content).toBe(stood.content)
      // resvg doesn't read the shorthand: it's written out, its size and family drawn as longhands are.
      const large = yield* checked(`style="font:50px/1.2 Arial"`, [Assets.font("Arial", bungee)])
      expect(large.content).not.toBe(stood.content)
      expect(large.content).toBe(
        (yield* checked(`style="font-size:50px;line-height:1.2;font-family:Arial"`, [Assets.font("Arial", bungee)]))
          .content,
      )
      // Each shorthand sets what it doesn't say back to normal, as CSS does: a bold one before it is undone.
      const weights = [Assets.font("Bold", new URL("../examples/cuadro/assets/fonts/Inter-Bold.otf", import.meta.url))]
      const regular = (yield* checked(`style="font:30px Inter"`, weights)).content
      expect((yield* checked(`style="font:bold 30px Inter"`, weights)).content).not.toBe(regular)
      expect((yield* checked(`style="font:bold 30px Inter;font:30px Inter"`, weights)).content).toBe(regular)
      // Its priority kept, and a name that needs quotes in an attribute in single ones.
      const important = yield* checked('style="font-family: Arial !important"', [Assets.font("Arial", bungee)])
      expect(important.picture).toEqual([])
      expect(important.content).toBe(stood.content)
      expect((yield* checked("font-family='Logo Sans'", [Assets.font("Logo Sans", bungee)])).picture).toEqual([])
      // A family only what draws no text asks for: a rule that matches nothing, a rectangle's, and a
      // font's own declaration.
      for (const unused of [
        "<style>.unused { font-family: Arial }</style>",
        '<rect width="10" height="10" font-family="Arial"/>',
        "<style>@font-face { font-family: Arial; src: local(Arial) }</style>",
      ]) {
        expect((yield* checked(unused)).picture).toEqual([])
      }
      // Text it shows that reads as CSS isn't its styling.
      expect((yield* checked('font-family="Inter"', [], 1, "font-family: Arial;")).picture).toEqual([])
      // And so in CSS, in quotes.
      const quoted = yield* checked('text{font-family:"Arial"}', [Assets.font("Arial", bungee)])
      expect(quoted.picture).toEqual([])
      expect(quoted.content).not.toBe((yield* checked('text{font-family:"Inter"}')).content)
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.effect("keeps one finding for text that holds still while a sibling moves it in the tree", () =>
    Effect.gen(function* () {
      const Shifted = Video.view({
        name: "Shifted",
        reads: { time: Video.Time },
        view: (h) =>
          h.group(
            // From frame 5, something before it moves it from r.0 to r.1.
            h.reads.time.frame >= 5 ? h.rect.geometry({ at: { x: 0, y: 0 }, width: 4, height: 4 }) : null,
            h.label
              .geometry({ at: { x: 280, y: 100 }, anchor: { y: "baseline" } })
              .style({ fontSize: 30, fill: "#FFFFFF" })
              .children("EDGE"),
          ),
      })
      const { picture } = yield* Composition.prepare(
        Film.composition({
          video: { width: 320, height: 180, fps: 10 },
          assets,
          timeline: () => Film.shot(Shifted, Effect.sleep("1 second")),
        }),
      ).pipe(Effect.flatMap((prepared) => Check.check(prepared)))
      expect(picture.map(({ code, node, firstFrame, frames }) => [code, node, firstFrame, frames])).toEqual([
        ["text_off_frame", "r.0", 0, 10],
      ])
    }).pipe(Effect.provide(services)),
  )

  it.effect("doesn't report what a stack holds past its box where its clip cuts it off", () =>
    Effect.gen(function* () {
      // A 100 by 40 stack, clipped to its box, holding a 100 by 100 rect: what runs past it isn't drawn.
      const Cropped = Video.view({
        name: "Cropped",
        view: (h) =>
          h.group.geometry({ at: { x: 10, y: 10 } }).children(
            h.group
              .column()
              .geometry({ width: 100, height: 40 })
              .style({ clip: { x: 0, y: 0, width: 100, height: 40 } })
              .children(h.rect.geometry({ width: 100, height: 100 }).style({ fill: "#FFFFFF" })),
            // The same, clipped a little lower than its box: what shows past it is still reported.
            h.group.geometry({ at: { x: 0, y: 60 } }).children(
              h.group
                .column()
                .geometry({ width: 100, height: 40 })
                .style({ clip: { x: 0, y: 0, width: 100, height: 50 } })
                .children(h.rect.geometry({ width: 100, height: 100 }).style({ fill: "#FFFFFF" })),
            ),
          ),
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 200, height: 200, fps: 10 },
          assets,
          timeline: () => Film.shot(Cropped, Effect.sleep("0.1 seconds")),
        }),
      )
      const { picture } = yield* Check.check(prepared)
      expect(picture.map(({ code, within }) => [code, within])).toEqual([
        ["layout_overflow", { left: 10, top: 70, right: 110, bottom: 110 }],
      ])
    }).pipe(Effect.provide(services)),
  )

  it.effect("doesn't report text that doesn't fit inside a group scaled to nothing", () =>
    Effect.gen(function* () {
      const Collapsed = Video.view({
        name: "Collapsed",
        view: (h) =>
          h.group.style({ transform: { origin: { x: 0, y: 0 }, scale: 0 } }).children(
            h.label
              .geometry({ at: { x: 10, y: 20 }, anchor: { y: "baseline" }, maxWidth: 1, maxHeight: 1 })
              .style({ fontSize: 20, fill: "#FFFFFF", minFontSize: 20 })
              .children("Hello"),
          ),
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 200, height: 100, fps: 10 },
          assets,
          timeline: () => Film.shot(Collapsed, Effect.sleep("0.1 seconds")),
        }),
      )
      expect((yield* Check.check(prepared)).picture).toEqual([])
    }).pipe(Effect.provide(services)),
  )

  it.effect("doesn't report what a mask lets nothing of through", () =>
    Effect.gen(function* () {
      // A 100 by 40 stack holding what's 100 high, under a mask faded out.
      const Masked = Video.view({
        name: "Masked",
        view: (h) =>
          h.group(
            h.mask(
              h.rect.geometry({ at: { x: 0, y: 0 }, width: 200, height: 100 }).style({ fill: "#FFFFFF", opacity: 0 }),
            ),
            h.group
              .column()
              .geometry({ width: 100, height: 40 })
              .children(h.rect.geometry({ width: 100, height: 100 }).style({ fill: "#FFFFFF" })),
          ),
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 200, height: 100, fps: 10 },
          assets,
          timeline: () => Film.shot(Masked, Effect.sleep("0.1 seconds")),
        }),
      )
      expect((yield* Check.check(prepared)).picture).toEqual([])
    }).pipe(Effect.provide(services)),
  )

  it.effect("doesn't report what a stack holds past its box where nothing is drawn, as when it's faded out", () =>
    Effect.gen(function* () {
      // 100 by 40 stacks, each holding what's 100 high but faded out where it runs past the box.
      const Faded = Video.view({
        name: "Faded",
        view: (h) =>
          h.group(
            // A shape faded out.
            h.group
              .column()
              .geometry({ width: 100, height: 40 })
              .children(h.rect.geometry({ width: 100, height: 100 }).style({ fill: "#FFFFFF", opacity: 0 })),
            // A group faded out.
            h.group.geometry({ at: { x: 0, y: 50 } }).children(
              h.group
                .column()
                .geometry({ width: 100, height: 40 })
                .children(
                  h.group
                    .style({ opacity: 0 })
                    .children(
                      h.rect.geometry({ at: { x: 0, y: 0 }, width: 100, height: 100 }).style({ fill: "#FFFFFF" }),
                    ),
                ),
            ),
            // A group whose big shape is faded out, and its small one fits.
            h.group.geometry({ at: { x: 0, y: 100 } }).children(
              h.group
                .column()
                .geometry({ width: 100, height: 40 })
                .children(
                  h.group(
                    h.rect
                      .geometry({ at: { x: 0, y: 0 }, width: 100, height: 100 })
                      .style({ fill: "#FFFFFF", opacity: 0 }),
                    h.rect.geometry({ at: { x: 0, y: 0 }, width: 20, height: 20 }).style({ fill: "#FFFFFF" }),
                  ),
                ),
            ),
            // Drawn, the same shape is reported.
            h.group.geometry({ at: { x: 0, y: 150 } }).children(
              h.group
                .column()
                .geometry({ width: 100, height: 40 })
                .children(h.rect.geometry({ width: 100, height: 100 }).style({ fill: "#FFFFFF" })),
            ),
          ),
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 200, height: 300, fps: 10 },
          assets,
          timeline: () => Film.shot(Faded, Effect.sleep("0.1 seconds")),
        }),
      )
      const { picture } = yield* Check.check(prepared)
      expect(picture.map(({ code, within }) => [code, within])).toEqual([
        ["layout_overflow", { left: 0, top: 150, right: 100, bottom: 190 }],
      ])
    }).pipe(Effect.provide(services)),
  )

  it.effect("reports text that holds still past the frame's edge while what it says changes", () =>
    Effect.gen(function* () {
      // A counter at the right edge, a timecode as wide on every frame, and a counter that grows.
      const Counter = Video.view({
        name: "Counter",
        reads: { time: Video.Time },
        view: (h) => {
          const { frame } = h.reads.time
          return h.group(
            h.label
              .geometry({ at: { x: 190, y: 20 }, anchor: { y: "baseline" } })
              .style({ fontSize: 14, fill: "#FFFFFF" })
              .children(`${100 + frame}`),
            h.label
              .geometry({ at: { x: 10, y: 50 }, anchor: { x: "end", y: "baseline" } })
              .style({ fontSize: 14, fill: "#FFFFFF", textAlign: "end" })
              .children(`00:0${frame}`),
            h.label
              .geometry({ at: { x: 190, y: 80 }, anchor: { y: "baseline" } })
              .style({ fontSize: 14, fill: "#FFFFFF" })
              .children("9".repeat(frame + 1)),
          )
        },
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 200, height: 100, fps: 10 },
          assets,
          timeline: () => Film.shot(Counter, Effect.sleep("0.5 seconds")),
        }),
      )
      const { picture } = yield* Check.check(prepared)
      // One for each label, whatever it says, from the first frame it runs past the edge on: the
      // counter that grows fits on the first, "9", and runs past from the second, "99".
      expect(picture.map(({ code, node, text, firstFrame, frames }) => [code, node, text, firstFrame, frames])).toEqual(
        [
          ["text_off_frame", "r.0", "101", 0, 5],
          ["text_off_frame", "r.1", "00:01", 0, 5],
          ["text_off_frame", "r.2", "99", 1, 4],
        ],
      )
    }).pipe(Effect.provide(services)),
  )

  it.effect("counts every frame text past the edge shows on, when it comes back after a gap", () =>
    Effect.gen(function* () {
      // Past the right edge on frames 0–1 and 4–5, gone between.
      const Blink = Video.view({
        name: "Blink",
        reads: { time: Video.Time },
        view: (h) => {
          const { frame } = h.reads.time
          return h.group(
            frame === 2 || frame === 3
              ? null
              : h.label
                  .geometry({ at: { x: 190, y: 20 }, anchor: { y: "baseline" } })
                  .style({ fontSize: 14, fill: "#FFFFFF" })
                  .children("Back"),
          )
        },
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 200, height: 100, fps: 10 },
          assets,
          timeline: () => Film.shot(Blink, Effect.sleep("0.6 seconds")),
        }),
      )
      const { picture } = yield* Check.check(prepared)
      expect(picture.map(({ code, firstFrame, lastFrame, frames }) => [code, firstFrame, lastFrame, frames])).toEqual([
        ["text_off_frame", 0, 5, 4],
      ])
    }).pipe(Effect.provide(services)),
  )

  it.effect("tells text that moves slowly across the frame's edge from text that holds still past it", () =>
    Effect.gen(function* () {
      // A quarter of a pixel a frame, over 160 frames: it comes in all along.
      const Slow = Video.view({
        name: "Slow",
        reads: { time: Video.Time },
        view: (h) =>
          h.label
            .geometry({ at: { x: -20 + h.reads.time.frame * 0.25, y: 40 }, anchor: { y: "baseline" } })
            .style({ fontSize: 20, fill: "#FFFFFF" })
            .children("Slowly"),
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 200, height: 80, fps: 10 },
          assets,
          timeline: () => Film.shot(Slow, Effect.sleep("16 seconds")),
        }),
      )
      expect((yield* Check.check(prepared)).picture).toEqual([])
    }).pipe(Effect.provide(services)),
  )

  it.effect("tells text moving under a clip that holds one of its edges still from text that holds still", () =>
    Effect.gen(function* () {
      // Moving right 5 px a frame from 40 px before the frame, inside a clip from 10 px before it:
      // what shows of it starts at the clip on every frame, but the text moves.
      const Clipped = Video.view({
        name: "Clipped",
        reads: { time: Video.Time },
        view: (h) =>
          h.group.style({ clip: { x: -10, y: 0, width: 400, height: 80 } }).children(
            h.label
              .geometry({ at: { x: -40 + h.reads.time.frame * 5, y: 40 }, anchor: { y: "baseline" } })
              .style({ fontSize: 20, fill: "#FFFFFF" })
              .children("Sliding in"),
          ),
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 200, height: 80, fps: 10 },
          assets,
          timeline: () => Film.shot(Clipped, Effect.sleep("0.5 seconds")),
        }),
      )
      expect((yield* Check.check(prepared)).picture).toEqual([])
    }).pipe(Effect.provide(services)),
  )

  it.effect("names no shot for what's found while a transition draws two of them", () =>
    Effect.gen(function* () {
      const Long = Video.view({
        name: "Long",
        view: (h) =>
          h.label
            .geometry({ at: { x: 0, y: 20 }, anchor: { y: "baseline" }, maxWidth: 30, maxHeight: 20 })
            .style({ fontSize: 16, fill: "#FFFFFF", minFontSize: 14 })
            .children("Much too long to fit"),
      })
      const Empty = Video.view({ name: "Empty", view: (h) => h.group })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 200, height: 200, fps: 10 },
          assets,
          timeline: () =>
            Effect.gen(function* () {
              yield* Film.shot(Long, Effect.sleep("1 second"))
              yield* Film.shot(Empty, Effect.sleep("1 second"), { enter: { kind: "fade", over: "0.4 seconds" } })
            }),
        }),
      )
      // The fade blends frames 8 to 11: the long text there is in neither shot alone.
      const { picture } = yield* Check.check(prepared)
      expect(picture.map(({ code, shot, firstFrame, frames }) => [code, shot, firstFrame, frames])).toEqual([
        ["text_overflow", "Long", 0, 8],
        ["text_overflow", undefined, 8, 4],
      ])
    }).pipe(Effect.provide(services)),
  )

  it.effect(
    "reports every child squeezed smaller than it measures on every frame it shows, not only while moving",
    () =>
      Effect.gen(function* () {
        // Three 60 px items in a 120 px column: each is placed in 40 px, so every item overflows its
        // own box even though the first two stay inside the column's 120 px height. The second item
        // slides in on the first two frames and holds still after; the fourth column clips its items.
        const Squeezed = Video.view({
          name: "Squeezed",
          reads: { time: Video.Time },
          view: (h) => {
            const { frame } = h.reads.time
            const item = (style: {
              readonly translate?: { readonly x: number; readonly y: number }
              readonly clip?: "box"
            }) =>
              h.group
                .column()
                .style(style)
                .children(
                  h.rect.geometry({ width: 100, height: 30 }).style({ fill: "#FFFFFF" }),
                  h.rect.geometry({ width: 100, height: 30 }).style({ fill: "#CCCCCC" }),
                )
            return h.group.row({ gap: 20 }).children(
              h.group
                .column()
                .geometry({ width: 100, height: 120 })
                .children(item({}), item(frame < 2 ? { translate: { x: -10, y: 0 } } : {}), item({})),
              // Clipped to its own box, a squeezed item shows nothing past it.
              h.group
                .column()
                .geometry({ width: 100, height: 120 })
                .children(item({ clip: "box" }), item({ clip: "box" }), item({ clip: "box" })),
            )
          },
        })
        const prepared = yield* Composition.prepare(
          Film.composition({
            video: { width: 300, height: 200, fps: 10 },
            assets,
            timeline: () => Film.shot(Squeezed, Effect.sleep("0.6 seconds")),
          }),
        )
        const { picture } = yield* Check.check(prepared)
        expect(
          picture.map(({ code, node, firstFrame, lastFrame, frames, within }) => [
            code,
            node,
            firstFrame,
            lastFrame,
            frames,
            within,
          ]),
        ).toEqual([
          ["layout_overflow", "r.0.0", 0, 5, 6, { left: 0, top: 0, right: 100, bottom: 40 }],
          ["layout_overflow", "r.0.1", 0, 5, 6, { left: -10, top: 40, right: 90, bottom: 80 }],
          ["layout_overflow", "r.0.2", 0, 5, 6, { left: 0, top: 80, right: 100, bottom: 120 }],
        ])
      }).pipe(Effect.provide(services)),
  )

  it.effect("checks only one scene or range, without building frames outside it", () =>
    Effect.gen(function* () {
      const built: Array<string> = []
      const Intro = Video.view({
        name: "Intro",
        reads: { time: Video.Time },
        view: (h) => {
          built.push(`Intro:${h.reads.time.frame}`)
          if (h.reads.time.frame === 3) throw new Error("Intro exploded")
          return h.label
            .geometry({ at: { x: 10, y: 20 }, anchor: { y: "baseline" } })
            .style({ font: Mono })
            .children("intro")
        },
      })
      const Clean = Video.view({
        name: "Clean",
        reads: { time: Video.Time },
        view: (h) => {
          built.push(`Clean:${h.reads.time.frame}`)
          return h.rect.geometry({ width: 80, height: 40 }).style({ fill: "#112233" })
        },
      })
      const Lot = Video.view({
        name: "Lot",
        reads: { time: Video.Time },
        view: (h) => {
          built.push(`Lot:${h.reads.time.frame}`)
          return h.label
            .geometry({ at: { x: 60, y: 20 }, anchor: { y: "baseline" } })
            .style({ fontSize: 16 })
            .children("Overflowing")
        },
      })
      const prepared = yield* Composition.prepare(
        Film.composition({
          video: { width: 80, height: 40, fps: 10 },
          assets,
          timeline: () =>
            Effect.gen(function* () {
              yield* Film.shot(Intro, Effect.sleep("1 second"))
              yield* Film.shot(Clean, Effect.sleep("1 second"))
              yield* Film.shot(Lot, Effect.sleep("1 second"))
            }),
        }),
      )

      // One clean shot: builds only its frames, reports relative progress, and ignores Intro and Lot.
      built.length = 0
      const progress: Array<number> = []
      const clean = yield* Check.check(prepared, {
        scene: "Clean",
        checked: (done) => Effect.sync(() => void progress.push(done)),
      })
      expect(clean).toEqual({
        frames: 10,
        startFrame: 10,
        endFrame: 20,
        undeclared: [],
        broken: [],
        picture: [],
        footage: [],
      })
      expect(built).toEqual(Array.from({ length: 10 }, (_, frame) => `Clean:${frame}`))
      expect(progress).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10])

      // A shot with still text past the edge: attributes its first frame cleanly without crossing startFrame.
      built.length = 0
      const lot = yield* Check.check(prepared, { scene: "Lot" })
      expect(lot.frames).toBe(10)
      expect(lot.startFrame).toBe(20)
      expect(lot.endFrame).toBe(30)
      expect(lot.undeclared).toEqual([])
      expect(lot.broken).toEqual([])
      expect(
        lot.picture.map(({ code, shot, firstFrame, lastFrame, frames }) => [code, shot, firstFrame, lastFrame, frames]),
      ).toEqual([["text_off_frame", "Lot", 20, 29, 10]])
      expect(built).toEqual(Array.from({ length: 10 }, (_, frame) => `Lot:${frame}`))

      // A span inside a scene: frames local to the scene, reported in composition frames, never before startFrame.
      built.length = 0
      const sub = yield* Check.check(prepared, {
        scene: "Lot",
        span: { startFrame: Composition.FrameIndex.make(2), durationInFrames: 5 },
      })
      expect(sub.frames).toBe(5)
      expect(sub.startFrame).toBe(22)
      expect(sub.endFrame).toBe(27)
      expect(
        sub.picture.map(({ code, shot, firstFrame, lastFrame, frames }) => [code, shot, firstFrame, lastFrame, frames]),
      ).toEqual([["text_off_frame", "Lot", 22, 26, 5]])
      expect(built).toEqual(["Lot:2", "Lot:3", "Lot:4", "Lot:5", "Lot:6"])

      // A span across two shots: reports only findings in the span.
      built.length = 0
      const across = yield* Check.check(prepared, {
        span: { startFrame: Composition.FrameIndex.make(15), durationInFrames: 10 },
      })
      expect(across.frames).toBe(10)
      expect(across.startFrame).toBe(15)
      expect(across.endFrame).toBe(25)
      expect(
        across.picture.map(({ code, shot, firstFrame, lastFrame, frames }) => [
          code,
          shot,
          firstFrame,
          lastFrame,
          frames,
        ]),
      ).toEqual([["text_off_frame", "Lot", 20, 24, 5]])
      expect(built).toEqual([
        "Clean:5",
        "Clean:6",
        "Clean:7",
        "Clean:8",
        "Clean:9",
        "Lot:0",
        "Lot:1",
        "Lot:2",
        "Lot:3",
        "Lot:4",
      ])

      // Unknown scene and out-of-range span fail with FrameError.
      const unknown = yield* Effect.flip(Check.check(prepared, { scene: "Missing" }))
      expect(unknown.reason._tag).toBe("UnknownSceneError")
      const past = yield* Effect.flip(
        Check.check(prepared, {
          scene: "Clean",
          span: { startFrame: Composition.FrameIndex.make(5), durationInFrames: 10 },
        }),
      )
      expect(past.reason._tag).toBe("FrameOutOfRangeError")
    }).pipe(Effect.provide(services)),
  )
})
