import { expect, it } from "@effect/vitest"
import { ConfigProvider, Effect, FileSystem, Layer } from "effect"
import { fileURLToPath } from "node:url"
import { inter } from "../examples/hello-video/settings.ts"
import { HttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { Assets, GoogleFonts, Scene, Video } from "corte-video"
import { fonts, google, Inter, mono, services, skia, withCache } from "./support.ts"
import * as Metrics from "../packages/core/src/text/metrics.ts"

const line = (family?: string) =>
  Scene.Frame({
    width: 320,
    height: 80,
    root: Scene.Group({
      children: [
        Scene.Rect({ at: { x: 0, y: 0 }, width: 320, height: 80, fill: "#000000" }),
        Scene.Text({
          at: { x: 10, y: 55 },
          anchor: { y: "baseline" },
          fontSize: 40,
          fill: "#FFFFFF",
          ...(family === undefined ? {} : { family }),
          text: "iiiiiiii",
        }),
      ],
    }),
  })

it.effect("sets text in an extra font and rejects undeclared ones", () =>
  Effect.gen(function* () {
    const { look } = yield* skia()
    const proportional = yield* look(line())
    const monospaced = yield* look(line(mono.family))
    expect(monospaced.svg).toContain('font-family="JetBrains Mono" font-weight="500"')
    // Eight narrow glyphs take far more room in a monospaced face.
    expect(monospaced.inkColumns().at(-1) ?? 0).toBeGreaterThan((proportional.inkColumns().at(-1) ?? 0) + 60)

    const error = yield* Effect.flip(look(line("Comic Sans")))
    expect(error).toMatchObject({ _tag: "MissingAsset", kind: "font", key: "Comic Sans" })
    expect(error.message).toBe('Font "Comic Sans" is not declared in the composition assets')
  }).pipe(Effect.provide(services)),
)

it.effect("names fonts by any key: the SVG names the face the file holds", () =>
  Effect.gen(function* () {
    // "Heading" isn't the file's family; renderers match JetBrains Mono, weight 500, all the same.
    const aliased = yield* skia({ fonts: [Assets.font("Body", inter), Assets.font("Heading", mono.path)] })
    const heading = yield* aliased.look(line("Heading"))
    expect(heading.svg).toContain('font-family="JetBrains Mono" font-weight="500"')
    expect(heading.svg).toContain(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="320" height="80" viewBox="0 0 320 80" font-family="Inter" font-weight="600">',
    )
    const { look } = yield* skia()
    const named = yield* look(line(mono.family))
    expect(heading.inkColumns()).toEqual(named.inkColumns())

    const { files } = yield* Assets.fonts(fonts)
    expect(files.map(({ name, face }) => [name, face])).toEqual([
      ["Inter", { family: "Inter", weight: 600, style: "normal" }],
      ["JetBrains Mono", { family: "JetBrains Mono", weight: 500, style: "normal" }],
    ])
    const twice = yield* Effect.flip(Assets.fonts({ fonts: [Assets.font("A", inter), Assets.font("B", inter)] }))
    expect(twice.reason).toMatchObject({ _tag: "SameFaceError", first: "A", second: "B" })
    expect(twice.message).toBe(
      '"A" and "B" are the same face to corte (Inter 600 normal), which tells faces apart by family, weight and style alone, not by width or optical size: declare one of them',
    )
  }).pipe(Effect.provide(services)),
)

it.effect("draws a film without text with no font offline, and names the text and the SVG that need one", () =>
  withCache(
    Effect.gen(function* () {
      // Offline, with nothing cached, the default Inter isn't there: the film loads without a font.
      const { look } = yield* skia({})
      const blank = yield* look(
        Scene.Frame({
          width: 40,
          height: 20,
          root: Scene.Group({ children: [Scene.Rect({ at: { x: 0, y: 0 }, width: 40, height: 20, fill: "#FF0000" })] }),
        }),
      )
      expect(blank.at(20, 10)).toEqual([255, 0, 0])
      expect(blank.svg).not.toContain("font-family")

      const error = yield* Effect.flip(look(line()))
      expect(error).toMatchObject({ _tag: "TextWithoutFontError", node: "r.1", text: "iiiiiiii" })
      expect(error.message).toMatch(
        /^Text "iiiiiiii" at r\.1 has no font: assets\.fonts declares none, and Google's Inter, which it would be set in, didn't download \(.*tests run offline.*\)\. Connect once to download Inter, or declare a font$/,
      )

      // Text in a layer is named where it is in the frame, not in the layer's own.
      const layered = yield* Effect.flip(
        look(
          Scene.Frame({
            width: 320,
            height: 80,
            root: Scene.Group({
              children: [
                Scene.Rect({ at: { x: 0, y: 0 }, width: 320, height: 80, fill: "#000000" }),
                { _tag: "Group", layer: {}, children: [line().root.children[1] ?? Scene.Group({ children: [] })] },
              ],
            }),
          }),
        ),
      )
      expect(layered).toMatchObject({ _tag: "TextWithoutFontError", node: "r.1.0", text: "iiiiiiii" })

      // Faded out, as a label before it fades in, text shows nothing and needs no font, in lines or
      // along a curve: the frame draws as `corte check` reads it.
      const hidden = { x: 0, y: 10, fontSize: 12, fill: "#FFFFFF", opacity: 0 }
      const faded = yield* look(
        Scene.Frame({
          width: 40,
          height: 20,
          root: Scene.Group({
            children: [
              Scene.Rect({ at: { x: 0, y: 0 }, width: 40, height: 20, fill: "#FF0000" }),
              Scene.Text({ ...hidden, text: "hidden" }),
              Scene.TextPath({ ...hidden, path: { d: "M0 10 L40 10" }, text: "hidden" }),
              // Under a mask that lets nothing through, as one faded out, it shows nothing either.
              Scene.Group({
                mask: [Scene.Rect({ at: { x: 0, y: 0 }, width: 40, height: 20, fill: "#FFFFFF", opacity: 0 })],
                children: [Scene.Text({ ...hidden, opacity: 1, text: "masked" })],
              }),
              // A layer is drawn apart before the frame is, so it's passed by there too: faded out, under
              // a mask that lets nothing through, or clipped away by the groups around it.
              Scene.Group({ layer: {}, opacity: 0, children: [Scene.Text({ ...hidden, opacity: 1, text: "layer" })] }),
              Scene.Group({
                mask: [],
                children: [
                  Scene.Group({ layer: {}, children: [Scene.Text({ ...hidden, opacity: 1, text: "layer" })] }),
                ],
              }),
              Scene.Group({
                clip: { x: 0, y: 0, width: 20, height: 20 },
                children: [
                  Scene.Group({
                    layer: {},
                    clip: { x: 30, y: 0, width: 10, height: 20 },
                    children: [Scene.Text({ ...hidden, opacity: 1, text: "layer" })],
                  }),
                ],
              }),
            ],
          }),
        }),
      )
      expect(faded.at(20, 10)).toEqual([255, 0, 0])

      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()
      const svg = (body: string) =>
        `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" viewBox="0 0 40 20">${body}</svg>`
      yield* fs.writeFileString(`${directory}/dot.svg`, svg('<circle cx="10" cy="10" r="5" fill="#00FF00"/>'))
      yield* fs.writeFileString(`${directory}/sign.svg`, svg('<text x="0" y="15">Open</text>'))
      // Text commented out, or with nothing in it, sets nothing.
      yield* fs.writeFileString(
        `${directory}/quiet.svg`,
        svg('<!-- <text x="0" y="15">Open</text> --><text x="0" y="15"> </text><text/><circle cx="5" cy="5" r="2"/>'),
      )
      const format = { fps: 30, width: 320 }
      const loaded = yield* Assets.load(
        { images: [Assets.image("dot", `${directory}/dot.svg`), Assets.image("quiet", `${directory}/quiet.svg`)] },
        format,
      )
      expect(loaded.fonts).toMatchObject({ families: {} })
      expect(loaded.fonts.unavailable).toContain("tests run offline")
      const sign = yield* Effect.flip(Assets.load({ images: [Assets.image("sign", `${directory}/sign.svg`)] }, format))
      expect(sign.reason).toMatchObject({ _tag: "NoFontsError", asset: "sign", path: `${directory}/sign.svg` })
      expect(sign.message).toBe(
        `The SVG "sign" (${directory}/sign.svg) draws text, and there is no font to set it in: connect once to download Google's Inter, declare a font, or export its text as paths`,
      )
      // Text in a CDATA section, what looks like a comment in one included, and text in an SVG
      // embedded in another beside a shape, need a font too.
      yield* fs.writeFileString(`${directory}/cdata.svg`, svg('<text x="0" y="15"><![CDATA[Open]]></text>'))
      yield* fs.writeFileString(
        `${directory}/remark.svg`,
        svg('<rect width="40" height="20"/><text x="0" y="15"><![CDATA[<!--Open-->]]></text>'),
      )
      const inner = Buffer.from(svg('<text x="0" y="15">Open</text>')).toString("base64")
      yield* fs.writeFileString(
        `${directory}/nested.svg`,
        svg(
          `<rect width="40" height="20" fill="#FF0000"/><image width="40" height="20" href="data:image/svg+xml;base64,${inner}"/>`,
        ),
      )
      // A `>` in a quoted attribute doesn't end the tag.
      yield* fs.writeFileString(
        `${directory}/quoted.svg`,
        svg('<rect width="40" height="20"/><text x="0" y="15" data-note="a>b">Open</text>'),
      )
      // Text defined once and drawn with a <use>, as an icon set draws its labels.
      yield* fs.writeFileString(
        `${directory}/used.svg`,
        svg('<defs><text id="label" x="0" y="15">Open</text></defs><rect width="40" height="20"/><use href="#label"/>'),
      )
      // A rule that hides every rect doesn't hide text.
      yield* fs.writeFileString(
        `${directory}/typed.svg`,
        svg('<style>rect { display: none }</style><text x="0" y="15">Open</text><circle cx="5" cy="5" r="2"/>'),
      )
      // A span painted where the text around it isn't.
      yield* fs.writeFileString(
        `${directory}/spanned.svg`,
        svg('<text x="0" y="15" fill="none"><tspan fill="#000000">Open</tspan></text><circle cx="5" cy="5" r="2"/>'),
      )
      // A rule for text that shows what a rule for its class hides.
      yield* fs.writeFileString(
        `${directory}/restored.svg`,
        svg(
          "<style>.label { display: none } text.label { display: inline }</style>" +
            '<text class="label" x="0" y="15">Open</text><circle cx="5" cy="5" r="2"/>',
        ),
      )
      for (const name of ["cdata", "remark", "nested", "quoted", "used", "typed", "spanned", "restored"]) {
        const error = yield* Effect.flip(
          Assets.load({ images: [Assets.image(name, `${directory}/${name}.svg`)] }, format),
        )
        expect(error.reason).toMatchObject({ _tag: "NoFontsError", asset: name })
      }
      // A CDATA section with nothing in it, or only markup-looking characters outside a <text>, sets nothing.
      yield* fs.writeFileString(
        `${directory}/blank.svg`,
        svg(
          '<style><![CDATA[ <text>rule</text> ]]></style><text x="0" y="15"><![CDATA[]]></text><text data-note="a>b"/><circle cx="5" cy="5" r="2"/>',
        ),
      )
      yield* Assets.load({ images: [Assets.image("blank", `${directory}/blank.svg`)] }, format)
      // Text the SVG never draws, defined and not used, or hidden by an attribute or by CSS, sets nothing.
      yield* fs.writeFileString(
        `${directory}/hidden.svg`,
        svg(
          '<style>.off { display: none }</style><defs><text id="unused">Unused</text></defs>' +
            '<text x="0" y="15" display="none">Hidden</text><g display="none"><text y="15">Hidden</text></g>' +
            '<text class="off" y="15">Hidden</text><text y="15" style="fill: red; display: none">Hidden</text>' +
            '<rect width="40" height="20"/>',
        ),
      )
      // Nor does text in an SVG it embeds and never draws, hidden or left in <defs>.
      yield* fs.writeFileString(
        `${directory}/unshown.svg`,
        svg(
          `<defs><image id="kept" width="40" height="20" href="data:image/svg+xml;base64,${inner}"/></defs>` +
            `<image display="none" width="40" height="20" href="data:image/svg+xml;base64,${inner}"/>` +
            '<rect width="40" height="20"/>',
        ),
      )
      yield* Assets.load({ images: [Assets.image("unshown", `${directory}/unshown.svg`)] }, format)
      yield* Assets.load({ images: [Assets.image("hidden", `${directory}/hidden.svg`)] }, format)
    }),
  ).pipe(Effect.scoped, Effect.provide(services)),
)

// A font's tables, by the directory of its sfnt at `at`: tag, checksum and bytes.
const tablesOf = (bytes: Uint8Array, at = 0) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    flavor: view.getUint32(at),
    tables: Array.from({ length: view.getUint16(at + 4) }, (_, index) => {
      const record = at + 12 + index * 16
      const offset = view.getUint32(record + 8)
      return {
        tag: view.getUint32(record),
        checksum: view.getUint32(record + 4),
        data: bytes.slice(offset, offset + view.getUint32(record + 12)),
      }
    }),
  }
}

const padded = (length: number) => (length + 3) & ~3

const deflate = (data: Uint8Array) =>
  Effect.promise(
    async () =>
      new Uint8Array(
        await new Response(
          new Blob([Uint8Array.from(data)]).stream().pipeThrough(new CompressionStream("deflate")),
        ).arrayBuffer(),
      ),
  )

// A WOFF of a TrueType file, as the WOFF 1.0 specification lays one out: each table compressed
// where that makes it smaller, stored as it is where not.
const woffOf = Effect.fnUntraced(function* (ttf: Uint8Array) {
  const { flavor, tables } = tablesOf(ttf)
  const stored = yield* Effect.forEach(tables, (table) =>
    Effect.map(deflate(table.data), (packed) => ({
      ...table,
      stored: packed.length < table.data.length ? packed : table.data,
    })),
  )
  const header = 44 + 20 * stored.length
  const out = new Uint8Array(header + stored.reduce((total, { stored }) => total + padded(stored.length), 0))
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x77_4f_46_46)
  view.setUint32(4, flavor)
  view.setUint32(8, out.length)
  view.setUint16(12, stored.length)
  view.setUint32(16, 12 + 16 * tables.length + tables.reduce((total, { data }) => total + padded(data.length), 0))
  let at = header
  stored.forEach(({ tag, checksum, data, stored }, index) => {
    const record = 44 + index * 20
    view.setUint32(record, tag)
    view.setUint32(record + 4, at)
    view.setUint32(record + 8, stored.length)
    view.setUint32(record + 12, data.length)
    view.setUint32(record + 16, checksum)
    out.set(stored, at)
    at += padded(stored.length)
  })
  return out
})

// A collection of fonts, as a TTC lays one out: a header, then each face's table directory
// pointing into the tables that follow.
const collectionOf = (fonts: ReadonlyArray<Uint8Array>) => {
  const read = fonts.map((bytes) => tablesOf(bytes))
  const directories = read.map(({ tables }) => 12 + 16 * tables.length)
  const header = 12 + 4 * fonts.length
  let at = header + directories.reduce((total, size) => total + size, 0)
  const placed = read.map(({ tables }) =>
    tables.map((table) => {
      const offset = at
      at += padded(table.data.length)
      return { ...table, offset }
    }),
  )
  const out = new Uint8Array(at)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x74_74_63_66)
  view.setUint32(4, 0x00_01_00_00)
  view.setUint32(8, fonts.length)
  let directory = header
  read.forEach(({ flavor }, face) => {
    view.setUint32(12 + face * 4, directory)
    view.setUint32(directory, flavor)
    view.setUint16(directory + 4, placed[face]?.length ?? 0)
    placed[face]?.forEach(({ tag, checksum, data, offset }, index) => {
      const record = directory + 12 + index * 16
      view.setUint32(record, tag)
      view.setUint32(record + 4, checksum)
      view.setUint32(record + 8, offset)
      view.setUint32(record + 12, data.length)
      out.set(data, offset)
    })
    directory += directories[face] ?? 0
  })
  return out
}

it.effect("unwraps a WOFF2 and a WOFF into corte's cache once, and sets each as the font it holds", () =>
  withCache(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const ttf = yield* fs.readFile(fileURLToPath(mono.path))
      yield* fs.writeFile(`${folder}/Mono.woff`, yield* woffOf(ttf))
      const woff2 = new URL("./fixtures/JetBrainsMono-Medium.woff2", import.meta.url)
      const options = { fonts: [Assets.font("Inter", inter), Assets.font("Web", woff2)] }
      const old = { fonts: [Assets.font("Inter", inter), Assets.font("Web", `${folder}/Mono.woff`)] }
      const first = yield* Assets.fonts(options)
      expect(first.files[1]?.face).toEqual({ family: "JetBrains Mono", weight: 500, style: "normal" })
      expect(first.files[1]?.path).toMatch(/fonts\/woff2\/[0-9a-f]{64}\.ttf$/)
      const woff = yield* Assets.fonts(old)
      expect(woff.files[1]?.face).toEqual({ family: "JetBrains Mono", weight: 500, style: "normal" })
      expect(woff.files[1]?.path).toMatch(/fonts\/woff\/[0-9a-f]{64}\.ttf$/)
      // A WOFF holds the tables of the file it was made from, byte for byte.
      const unwrapped = tablesOf(woff.files[1]?.bytes ?? new Uint8Array()).tables
      const made = [...tablesOf(ttf).tables].sort((a, b) => a.tag - b.tag)
      const same = (a: Uint8Array, b: Uint8Array | undefined) =>
        a.length === b?.length && a.every((byte, index) => byte === b[index])
      expect(unwrapped.length).toBe(made.length)
      expect(unwrapped.every(({ data }, index) => same(data, made[index]?.data))).toBe(true)
      // Read from the cache the second time: the same files.
      expect((yield* Assets.fonts(options)).files[1]?.path).toBe(first.files[1]?.path)
      expect((yield* Assets.fonts(old)).files[1]?.path).toBe(woff.files[1]?.path)
      // Nothing left beside them but the files themselves.
      const name = (path: string | undefined) => path?.split("/").at(-1)
      const kept = (path: string | undefined) => fs.readDirectory(path?.replace(/\/[^/]+$/, "") ?? "")
      expect(yield* kept(woff.files[1]?.path)).toEqual([name(woff.files[1]?.path)])
      expect(yield* kept(first.files[1]?.path)).toEqual([name(first.files[1]?.path)])
      // Set as the TrueType they were made from is.
      const ttfLine = yield* (yield* skia({
        fonts: [Assets.font("Inter", inter), Assets.font("Web", mono.path)],
      })).look(line("Web"))
      expect((yield* (yield* skia(options)).look(line("Web"))).inkColumns()).toEqual(ttfLine.inkColumns())
      expect((yield* (yield* skia(old)).look(line("Web"))).inkColumns()).toEqual(ttfLine.inkColumns())

      // A cache corte can't write to is said to be one, and not taken for a font it can't read.
      yield* fs.writeFile(`${folder}/file`, new Uint8Array())
      const unwritable = yield* Effect.flip(
        Assets.fonts(old).pipe(
          Effect.provideService(
            ConfigProvider.ConfigProvider,
            ConfigProvider.fromUnknown({ CORTE_CACHE: `${folder}/file/cache` }),
          ),
        ),
      )
      expect(unwritable.reason).toMatchObject({ _tag: "CacheUnwritableError", asset: "Web" })
      expect(unwritable.message).toMatch(
        /^corte couldn't write the font "Web" into its cache \(.+\/woff\/[0-9a-f]{64}\.ttf\): set CORTE_CACHE to a folder it can write to$/,
      )
      yield* fs.writeFile(`${folder}/Broken.woff2`, new TextEncoder().encode("wOF2 and nothing a font holds"))
      const broken = yield* Effect.flip(Assets.fonts({ fonts: [Assets.font("Broken", `${folder}/Broken.woff2`)] }))
      expect(broken.reason).toMatchObject({ _tag: "NotAFontError", problem: "Malformed" })
      yield* fs.writeFile(`${folder}/Broken.woff`, new TextEncoder().encode("wOFF\u0000\u0001\u0000\u0000"))
      const short = yield* Effect.flip(Assets.fonts({ fonts: [Assets.font("Short", `${folder}/Broken.woff`)] }))
      expect(short.reason).toMatchObject({ _tag: "NotAFontError", problem: "Malformed" })
    }),
  ).pipe(Effect.scoped, Effect.provide(services)),
)

it.effect("cuts the face `face` names out of a collection, under any name, and lists the faces when it's missing", () =>
  withCache(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      const ttc = `${folder}/Both.ttc`
      yield* fs.writeFile(
        ttc,
        collectionOf([yield* fs.readFile(fileURLToPath(inter)), yield* fs.readFile(fileURLToPath(mono.path))]),
      )
      // By its full name or its PostScript name, under a name of the film's own.
      const loaded = yield* Assets.fonts({
        fonts: [
          Assets.font("Code", ttc, { face: "JetBrains Mono Medium" }),
          Assets.font("Title", ttc, { face: "Inter-SemiBold" }),
        ],
      })
      expect(loaded.files.map(({ name, face }) => [name, face.family])).toEqual([
        ["Code", "JetBrains Mono"],
        ["Title", "Inter"],
      ])
      expect(loaded.files[0]?.path).toMatch(/fonts\/collection\/[0-9a-f]{64}-1\.ttf$/)
      expect(loaded.files[1]?.path).toMatch(/fonts\/collection\/[0-9a-f]{64}-0\.ttf$/)
      // Set as the file the face came from is.
      const cut = yield* skia({ fonts: [Assets.font("Code", ttc, { face: "JetBrains Mono Medium" })] })
      const whole = yield* skia({ fonts: [Assets.font("Code", mono.path)] })
      expect((yield* cut.look(line("Code"))).inkColumns()).toEqual((yield* whole.look(line("Code"))).inkColumns())

      const faces = '"Inter SemiBold" (Inter-SemiBold), "JetBrains Mono Medium" (JetBrainsMono-Medium)'
      const missing = yield* Effect.flip(Assets.fonts({ fonts: [Assets.font("Code", ttc)] }))
      expect(missing.reason).toMatchObject({ _tag: "FaceNotFoundError", asset: "Code" })
      expect(missing.message).toBe(
        `"Code" is a collection of 2 faces, ${ttc}: say which with Assets.font("Code", file, { face: "Inter SemiBold" }), by its full or PostScript name. Its faces: ${faces}`,
      )
      const wrong = yield* Effect.flip(Assets.fonts({ fonts: [Assets.font("Code", ttc, { face: "Helvetica" })] }))
      expect(wrong.message).toBe(
        `"Code" asks for the face "Helvetica", which ${ttc} doesn't hold. Its faces, by full and PostScript name: ${faces}`,
      )
      // The same face asked for in another case is the same font, declared once.
      const twice = yield* Assets.fonts({
        fonts: [
          Assets.font("Code", ttc, { face: "JetBrains Mono Medium" }),
          Assets.font("Code", ttc, { face: "jetbrains mono medium" }),
        ],
      })
      expect(twice.files).toHaveLength(1)
      // A face left to a value that may be missing reads as none.
      const maybe: string | undefined = undefined
      const none = yield* Effect.flip(Assets.fonts({ fonts: [Assets.font("Code", ttc, { face: maybe })] }))
      expect(none.reason).toMatchObject({ _tag: "FaceNotFoundError" })
      // On a file of one face, `face` checks it.
      const single = yield* Effect.flip(
        Assets.fonts({ fonts: [Assets.font("Code", mono.path, { face: "JetBrains Mono Bold" })] }),
      )
      expect(single.reason).toMatchObject({ _tag: "FaceNotFoundError", face: "JetBrains Mono Bold" })
      const right = yield* Assets.fonts({ fonts: [Assets.font("Code", mono.path, { face: "JetBrainsMono-Medium" })] })
      expect(right.files[0]?.path).toBe(fileURLToPath(mono.path))
    }),
  ).pipe(Effect.scoped, Effect.provide(services)),
)

it.effect("sets text in Google's Inter when a film declares no font, downloaded once into corte's cache", () =>
  withCache(
    Effect.gen(function* () {
      // The first load downloads it; the second reads it from the cache, offline.
      const first = yield* Assets.fonts({}).pipe(Effect.provide(google({ "Inter 400": inter })))
      expect(first.fonts.defaultFamily).toBe("Inter")
      expect(first.files.map(({ name, face }) => [name, face])).toEqual([
        ["Inter", { family: "Inter", weight: 600, style: "normal" }],
      ])
      expect(first.files[0]?.path).toMatch(/fonts\/google\/Inter\/400\.ttf$/)
      const again = yield* Assets.fonts({})
      expect(again.files.map(({ path }) => path)).toEqual(first.files.map(({ path }) => path))
      const { look } = yield* skia({})
      const declared = yield* skia({ fonts: [Assets.font("Inter", inter)] })
      expect((yield* look(line())).inkColumns()).toEqual((yield* declared.look(line())).inkColumns())
    }),
  ).pipe(Effect.scoped, Effect.provide(services)),
)

it.effect("gives up on a Google that never answers, and loads a film that declares no font without one", () =>
  withCache(
    Effect.gen(function* () {
      const silent = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.never),
      )
      // The load reads the cache on the real file system before it asks Google, so the test clock
      // moves on, a second at a time, until it ends.
      const ticking = Effect.forever(
        TestClock.adjust("1 second").pipe(Effect.andThen(TestClock.withLive(Effect.sleep("1 millis")))),
      )
      const { fonts } = yield* Effect.raceFirst(Assets.fonts({}).pipe(Effect.provide(silent)), ticking)
      expect(fonts.families).toEqual({})
      expect(fonts.unavailable).toContain("no answer in 15 seconds")
    }),
  ).pipe(Effect.scoped, Effect.provide(services)),
)

it.effect("makes Google faces by family, names them by weight and slant, and says when one won't download", () =>
  withCache(
    Effect.gen(function* () {
      const bold = new URL("../examples/cuadro/assets/fonts/Inter-Bold.otf", import.meta.url)
      const Google = google({ "Inter 600": inter, "Inter 700": bold, "JetBrains Mono 500 italic": mono.path })
      expect([
        GoogleFonts.Inter().name,
        GoogleFonts.Inter({ weight: 700 }).name,
        GoogleFonts.Inter({ weight: 700, style: "italic" }).name,
        GoogleFonts.Arimo({ weight: 700, name: "Arial" }).name,
      ]).toEqual(["Inter", "Inter 700", "Inter 700 italic", "Arial"])
      const Body = GoogleFonts.Inter({ weight: 600 })
      const Bold = GoogleFonts.Inter({ weight: 700 })
      const Slanted = GoogleFonts.JetBrains_Mono({ weight: 500, style: "italic" })
      // The same face declared twice is one; the order says which is the default.
      const { fonts, files } = yield* Assets.fonts({
        fonts: [Body, Bold, Slanted, GoogleFonts.Inter({ weight: 600 })],
      }).pipe(Effect.provide(Google))
      expect(fonts.defaultFamily).toBe("Inter 600")
      expect(files.map(({ name, face }) => [name, face.weight])).toEqual([
        ["Inter 600", 600],
        ["Inter 700", 700],
        ["JetBrains Mono 500 italic", 500],
      ])
      // Another file under a name a face holds is a mistake.
      const taken = yield* Effect.flip(Assets.fonts({ fonts: [Body, Assets.font("Inter 600", mono.path)] }))
      expect(taken.reason).toMatchObject({
        _tag: "AssetNameTakenError",
        key: "Inter 600",
        first: "font",
        second: "font",
      })
      // A face neither cached nor downloadable fails the load, naming it.
      const offline = yield* Effect.flip(Assets.fonts({ fonts: [GoogleFonts.Lora({ weight: 500, style: "italic" })] }))
      expect(offline.reason).toMatchObject({
        _tag: "FontDownloadError",
        asset: "Lora 500 italic",
        family: "Lora",
        weight: 500,
        style: "italic",
        url: "https://fonts.googleapis.com/css2?family=Lora:ital,wght@1,500",
      })
      expect(offline.message).toBe(
        `Cannot download the Google font "Lora 500 italic" (Lora 500 italic) from https://fonts.googleapis.com/css2?family=Lora:ital,wght@1,500: connect once to keep it in corte's cache, or declare a file with Assets.font`,
      )
      // A weight Google doesn't serve fails as plainly.
      const unserved = yield* Effect.flip(
        Assets.fonts({ fonts: [GoogleFonts.Inter({ weight: 300 })] }).pipe(Effect.provide(Google)),
      )
      expect(unserved.reason).toMatchObject({ _tag: "FontDownloadError", asset: "Inter 300", status: 400 })
      expect(unserved.message).toBe(
        `Google doesn't serve the font "Inter 300" (Inter 300): https://fonts.googleapis.com/css2?family=Inter:wght@300 answered 400. Pick a weight and style its family has, or declare a file with Assets.font`,
      )
    }),
  ).pipe(Effect.scoped, Effect.provide(services)),
)

it.effect("sets text in a face by value, a label's or a stretch's own", () =>
  Effect.gen(function* () {
    // @ts-expect-error a weight Inter doesn't have
    GoogleFonts.Inter({ weight: 950 })
    // @ts-expect-error Press Start 2P has no italic
    GoogleFonts.Press_Start_2P({ style: "italic" })
    // @ts-expect-error Buda has no 400, so it needs its weight
    GoogleFonts.Buda()
    const Body = Assets.font("Body", inter)
    // @ts-expect-error fonts are a list of faces, not keys
    const record: Assets.Options = { fonts: { Body: inter } }
    expect(record).toBeDefined()
    // @ts-expect-error a face is a value, not a name
    expect(Video.textWidth({ families: {} }, "a", 10, "Body")).toBe(0)
    expect(Body.name).toBe("Body")
  }),
)

it.effect("takes the first font as the default, one face per name, and checks image ids and formats", () =>
  Effect.gen(function* () {
    const format = { fps: 30, width: 320 }
    const load = (options: Assets.Options) => Effect.flip(Assets.load(options, format))
    const several = yield* Assets.load(
      { fonts: [Assets.font(mono.family, mono.path), Assets.font("Inter", inter)] },
      format,
    )
    expect(several.fonts.defaultFamily).toBe("JetBrains Mono")
    const twice = yield* Assets.fonts({ fonts: [Assets.font("Inter", inter), Assets.font("Inter", inter)] })
    expect(twice.files.map(({ name }) => name)).toEqual(["Inter"])
    const taken = yield* Effect.flip(
      Assets.fonts({ fonts: [Assets.font("Inter", inter), Assets.font("Inter", mono.path)] }),
    )
    expect(taken.reason).toMatchObject({ _tag: "AssetNameTakenError", key: "Inter", first: "font", second: "font" })
    const badId = yield* load({ fonts: [Assets.font("Inter", inter)], images: [Assets.image("wave art", inter)] })
    expect(badId.reason).toMatchObject({ _tag: "InvalidAssetNameError", kind: "image", key: "wave art" })
    const notAnImage = yield* load({ fonts: [Assets.font("Inter", inter)], images: [Assets.image("wave", inter)] })
    expect(notAnImage.reason).toMatchObject({ _tag: "NotAnImageError", asset: "wave" })
    expect(notAnImage.message).toContain("must be a PNG, JPEG, WebP, GIF or SVG")
  }).pipe(Effect.provide(services)),
)

it.effect("tells a font's missing characters from its character map, past those corte measures", () =>
  Effect.gen(function* () {
    const bytes = yield* (yield* FileSystem.FileSystem).readFile(fileURLToPath(inter))
    const metrics = yield* Metrics.parse(bytes, "Inter")
    // Cyrillic is in Inter; Japanese and emoji aren't. Spaces and an emoji's joiner draw nothing either way.
    expect(Metrics.missing(metrics, "Жук 映画 🎬‍✓")).toEqual(["映", "画", "🎬"])
    // A variation selector picks how the character before it is drawn: it needs no glyph of its own.
    expect(Metrics.missing(metrics, "✓\uFE0F ✓\uFE0E")).toEqual([])
  }).pipe(Effect.provide(services)),
)

it.effect("measures real glyph advances for extended Latin and Cyrillic mapped by the font", () =>
  Effect.gen(function* () {
    const bytes = yield* (yield* FileSystem.FileSystem).readFile(fileURLToPath(inter))
    const metrics = yield* Metrics.parse(bytes, "Inter")
    // Polish diacritics outside Latin-1 (U+0104..U+017C) and Cyrillic must use their real hmtx
    // advances rather than falling back to the average width.
    for (const ch of ["ą", "ć", "ę", "ł", "ń", "ś", "ź", "ż", "Ł", "Ż", "Ж"]) {
      expect(metrics.advances[ch]).toBeDefined()
    }
    // Narrow "ł" must be measurably narrower than wide "Ż" and "Ж" in proportional Inter.
    expect(metrics.advances["ł"]!).toBeLessThan(metrics.advances["Ż"]! - 0.2)
    expect(metrics.advances["ł"]!).toBeLessThan(metrics.advances["Ж"]! - 0.4)
    expect(metrics.advances["ł"]).not.toBe(metrics.fallback)
    // An explicit character list still restricts what parse measures.
    const subset = yield* Metrics.parse(bytes, "Inter", ["a", "b"])
    expect(Object.keys(subset.advances).sort()).toEqual(["a", "b"])
    // Measuring the rest of the map preserves the fallback of the original sample.
    const latin = yield* Metrics.parse(bytes, "Inter", Metrics.defaultCharacters)
    expect(metrics.fallback).toBe(latin.fallback)
  }).pipe(Effect.provide(services)),
)

it.effect("sets a family CSS reads only quoted, such as Press Start 2P", () =>
  Effect.gen(function* () {
    // `2P` isn't a CSS identifier, so the family is quoted: read bare, it would fall back to Inter.
    const pixel = new URL("../examples/cuadro/assets/fonts/PressStart2P-Regular.ttf", import.meta.url)
    const { look } = yield* skia({ fonts: [Inter, Assets.font("Pixel", pixel)] })
    const drawn = yield* look(line("Pixel"))
    expect(drawn.svg).toContain(`font-family="'Press Start 2P'"`)
    // Eight glyphs of a wide pixel face run far past where Inter's would end.
    expect(drawn.inkColumns().at(-1) ?? 0).toBeGreaterThan(250)
  }).pipe(Effect.scoped, Effect.provide(services)),
)
