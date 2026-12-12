import { fileURLToPath } from "node:url"
import { describe, expect, it } from "@effect/vitest"
import { Cause, Effect, Exit, FileSystem, Path, Schema, Stream, Terminal } from "effect"
import { CliError } from "effect/cli"
import { Assets, Pixels } from "corte-video"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import * as Generate from "../packages/cli/src/generate/pictures.ts"
import * as Doctor from "../packages/cli/src/commands/doctor.ts"
import * as Make from "../packages/cli/src/commands/generate.ts"
import * as Motion from "../packages/cli/src/reading/motion.ts"
import { answering, Json, problemOf } from "../packages/cli/src/terminal/report.ts"
import * as Sheet from "../packages/cli/src/generate/sheet.ts"
import { nativePlatform } from "../packages/core/src/internal/native.ts"
import { services, withGpu } from "./support.ts"

const cli = fileURLToPath(new URL("../packages/cli/src/cli.ts", import.meta.url))
const png = fileURLToPath(new URL("../packages/core/src/internal/png.ts", import.meta.url))

// Each describe's tests run at once, each in its own folder and process, and on CI's four cores they
// wait on each other: a minute each, not the default 5 s.
describe.concurrent("answers", { timeout: 60_000 }, () => {
  it("names every error by its tag, and carries what to do next", () => {
    expect(
      problemOf(new Generate.GenerateError({ message: "OpenAI needs an API key", next: "export OPENAI_API_KEY=…" })),
    ).toEqual({ code: "generate_error", message: "OpenAI needs an API key", next: "export OPENAI_API_KEY=…" })
    expect(
      problemOf(
        new Generate.ConsentRequired({
          message: "photo.png shows a person's face.",
          files: ["photo.png"],
          ask: "May corte send photo.png?",
          retry: "corte … --share-references",
        }),
      ),
    ).toEqual({
      code: "consent_required",
      message: "photo.png shows a person's face.",
      ask: "May corte send photo.png?",
      retry: "corte … --share-references",
    })
    expect(problemOf(new CliError.UserError({ cause: new Generate.GenerateError({ message: "inside" }) }))).toEqual({
      code: "generate_error",
      message: "inside",
    })
    expect(problemOf(new Error("plain"))).toEqual({ code: "failed", message: "plain" })
  })

  it("names an error's reason, and sends a broken install found anywhere under it to corte doctor", () => {
    expect(
      problemOf(
        new Assets.AssetError({
          reason: new Assets.SameFaceError({
            first: "Inter",
            second: "Body",
            face: { family: "Inter", weight: 600, style: "normal" },
          }),
        }),
      ),
    ).toEqual({
      code: "asset_error",
      reason: "same_face_error",
      message:
        '"Inter" and "Body" are the same face to corte (Inter 600 normal), which tells faces apart by family, weight and style alone, not by width or optical size: declare one of them',
    })
    const noGpu = new Pixels.GpuError({
      reason: new Pixels.GpuNotInstalledError({ platform: "linux-x64", cause: new Error("not found") }),
    })
    expect(
      problemOf(new Pixels.SourceError({ source: "World", reason: new Pixels.GpuFailedError({ cause: noGpu }) })),
    ).toMatchObject({ code: "source_error", reason: "gpu_failed_error", next: "corte doctor" })
    expect(
      problemOf(
        new Assets.AssetError({ reason: new Assets.FfmpegUnavailableError({ tool: "ffprobe", cause: "ENOENT" }) }),
      ),
    ).toMatchObject({ code: "asset_error", reason: "ffmpeg_unavailable_error", next: "corte doctor" })
    expect(
      problemOf(new Assets.AssetError({ reason: new Assets.NoFontsError({ asset: "Logo", path: "logo.svg" }) })),
    ).not.toHaveProperty("next")
  })

  it.effect("stops a prompt left with Escape as Ctrl-C stops a command, with no problem to answer", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(answering(Effect.fail(new Terminal.QuitError({}))))
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    }).pipe(Effect.provideService(Json, false), Effect.provide(services)),
  )
})

describe.concurrent("sheets", { timeout: 60_000 }, () => {
  const tile = (label: string, transparent: boolean): Sheet.Tile => ({
    label,
    width: 60,
    height: 60,
    rgba: new Uint8Array(60 * 60 * 4).map((_, index) => (index % 4 === 3 ? (transparent ? 0 : 255) : 200)),
  })

  it("labels each picture, and shows one with transparency on light and on dark, judged by its pixels", () => {
    const sheet = Sheet.compose([tile("1 sky.png", false), tile("2 cat.png", true)])
    expect({ width: sheet.width, height: sheet.height }).toEqual({
      width: 12 + 60 + 12 + 60 + 12 + 60 + 12,
      height: 12 + 60 + 26 + 12,
    })
    const at = (x: number, y: number) => [
      ...sheet.rgba.subarray((y * sheet.width + x) * 4, (y * sheet.width + x) * 4 + 3),
    ]
    expect(at(12 + 30, 12 + 30)).toEqual([200, 200, 200])
    expect(at(12 + 60 + 12 + 30, 12 + 30)).toEqual([238, 238, 238])
    expect(at(12 + 60 + 12 + 60 + 12 + 30, 12 + 30)).toEqual([18, 18, 22])
    // The label's first glyph, a "1", has ink in its stem.
    expect(at(12 + 2 * 2, 12 + 60 + 7 + 3 * 2)).toEqual([236, 232, 220])
    expect(Sheet.transparent(new Uint8Array([0, 0, 0, 255, 0, 0, 0, 254]))).toBe(true)
    expect(Sheet.transparent(new Uint8Array([0, 0, 0, 255]))).toBe(false)
  })
})

describe.concurrent("plans", { timeout: 60_000 }, () => {
  it.effect("reads a plan's pictures from the film's folder, its takes to choose from, and its defaults", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const film = yield* fs.makeTempDirectoryScoped()
      yield* fs.makeDirectory(`${film}/assets`)
      yield* fs.writeFileString(`${film}/assets/images.json`, "{}")
      expect(yield* Make.planFolder(`${film}/assets/images.json`)).toBe(film)
      const plan = yield* Schema.decodeEffect(Make.Plan)({
        size: "1080x1920",
        images: [
          { prompt: "A lighthouse at dusk" },
          {
            prompt: "a kite",
            output: "assets/kite.png",
            refs: ["assets/ref.png"],
            size: "400x400",
            transparent: true,
            takes: 2,
          },
          { prompt: "a cat", output: "assets/cat.png", takes: 2, take: 2 },
        ],
      })
      const jobs = yield* Make.jobsOf(plan, film)
      expect(jobs.map(({ image, wish, credit }) => ({ image, output: wish.output, take: wish.take, credit }))).toEqual([
        { image: 1, output: `${film}/assets/img/a-lighthouse-at-dusk.png`, take: 1, credit: true },
        { image: 2, output: `${film}/out/takes/2-kite-1.png`, take: 1, credit: false },
        { image: 2, output: `${film}/out/takes/2-kite-2.png`, take: 2, credit: false },
        { image: 3, output: `${film}/out/takes/3-cat-1.png`, take: 1, credit: false },
        { image: 3, output: `${film}/out/takes/3-cat-2.png`, take: 2, credit: false },
        { image: 3, output: `${film}/assets/cat.png`, take: 2, credit: true },
      ])
      expect(jobs[1]?.wish).toMatchObject({
        size: { width: 400, height: 400 },
        references: [`${film}/assets/ref.png`],
        background: "transparent",
      })
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})

/** Runs the CLI in a folder, without provider keys in its environment; gives its stdout as JSON and its exit code. */
const corte = Effect.fnUntraced(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const child = yield* spawner.spawn(
    ChildProcess.make(process.execPath, [cli, ...args], {
      cwd,
      stdin: "ignore",
      stderr: "ignore",
      extendEnv: true,
      env: { OPENAI_API_KEY: undefined, GEMINI_API_KEY: undefined },
    }),
  )
  const out = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString)
  const code = yield* child.exitCode
  const lines = out.trim().split("\n")
  const answer: unknown = JSON.parse(lines.at(-1) ?? "null")
  return { answer, lines: lines.length, code: Number(code) }
}, Effect.scoped)

/** A generator program of the test's: a picture in the shape asked, 32 pixels a unit, drawn here. */
const painter = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem
  const file = `${folder}/painter`
  yield* fs.writeFileString(
    file,
    [
      "#!/usr/bin/env bun",
      `import { encode } from ${JSON.stringify(png)}`,
      "const request = await Bun.file(process.argv[2]).json()",
      "if (request.prompt.includes('broken')) { console.error('the painter refuses'); process.exit(1) }",
      "const [a, b] = request.aspect.split(':').map(Number)",
      "const width = a * 32, height = b * 32",
      "const rgba = new Uint8Array(width * height * 4)",
      "for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rgba.set(Math.hypot(x - width / 2, y - height / 2) < Math.min(width, height) * 0.3 ? [220, 40, 30, 255] : [230, 230, 230, 255], (y * width + x) * 4)",
      "await Bun.write(request.output, encode({ width, height, rgba }))",
      "console.log(JSON.stringify({ credit: 'the test painter', license: 'Test' }))",
    ].join("\n"),
  )
  yield* fs.chmod(file, 0o755)
  return file
})

describe.concurrent("the CLI answers in JSON", { timeout: 60_000 }, () => {
  it.effect(
    "generate image: makes, keeps, takes, a dry run, and a plan",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const film = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(path.join(film, "assets"))
        const program = yield* painter(film)

        const first = yield* corte(film, [
          "generate",
          "image",
          "a red kite",
          "--size",
          "300x200",
          "--with",
          program,
          "--json",
        ])
        expect(first).toMatchObject({
          code: 0,
          lines: 1,
          answer: {
            ok: true,
            output: "assets/img/a-red-kite.png",
            size: "300x200",
            generated: true,
            take: 1,
            credits: "assets/CREDITS.md",
            sheet: expect.stringMatching(/^out\/sheets\/a-red-kite-[\da-f]{8}\.png$/),
          },
        })
        expect(Generate.pngSize(yield* fs.readFile(path.join(film, "assets/img/a-red-kite.png")))).toEqual({
          width: 300,
          height: 200,
        })
        // An opaque picture is stored without an alpha channel.
        expect((yield* fs.readFile(path.join(film, "assets/img/a-red-kite.png")))[25]).toBe(2)

        const again = yield* corte(film, [
          "generate",
          "image",
          "a red kite",
          "--size",
          "300x200",
          "--with",
          program,
          "--json",
        ])
        expect(again.answer).toMatchObject({ ok: true, generated: false })

        // The pick command is this one as typed, every flag kept, --takes swapped for --take <n>.
        const takes = yield* corte(film, [
          "generate",
          "image",
          "a lantern",
          "--size",
          "200x200",
          "--transparent",
          "--output",
          "assets/lantern.png",
          "--with",
          program,
          "--takes",
          "2",
          "--json",
        ])
        expect(takes.answer).toMatchObject({
          ok: true,
          takes: [
            { take: 1, generated: true, file: expect.stringMatching(/^out\/takes\/lantern-[\da-f]{8}-1\.png$/) },
            { take: 2, generated: true },
          ],
          next: `corte generate image 'a lantern' --size 200x200 --transparent --output assets/lantern.png --with ${program} --json --take <n>`,
        })
        expect(yield* fs.exists(path.join(film, "assets/lantern.png"))).toBe(false)
        const pick = yield* corte(film, [
          "generate",
          "image",
          "a lantern",
          "--size",
          "200x200",
          "--transparent",
          "--output",
          "assets/lantern.png",
          "--with",
          program,
          "--json",
          "--take",
          "2",
        ])
        expect(pick.answer).toMatchObject({ ok: true, output: "assets/lantern.png", generated: false, take: 2 })
        expect((yield* fs.readFile(path.join(film, "assets/lantern.png")))[25]).toBe(6)

        const dry = yield* corte(film, [
          "generate",
          "image",
          "a red kite",
          "--size",
          "300x200",
          "--with",
          program,
          "--take",
          "3",
          "--dry-run",
          "--json",
        ])
        expect(dry.answer).toMatchObject({
          ok: true,
          dryRun: true,
          toMake: 1,
          pictures: [{ take: 3, kept: false, aspect: "3:2" }],
        })

        yield* fs.writeFileString(
          path.join(film, "assets/pictures.json"),
          JSON.stringify({
            with: program,
            size: "100x100",
            images: [
              { prompt: "a red kite" },
              { prompt: "a blue kite", output: "assets/blue.png" },
              { prompt: "a green kite", output: "assets/green.png", takes: 2 },
            ],
          }),
        )
        const plan = yield* corte(film, ["generate", "images", "assets/pictures.json", "--json"])
        expect(plan).toMatchObject({
          code: 0,
          answer: { ok: true, generated: 4, kept: 0, failed: 0, sheet: "out/sheets/pictures.png" },
        })
        expect(plan.answer).toMatchObject({
          choose: [3],
          next: "corte generate images assets/pictures.json --json --choose 3=<n>",
        })
        // The painter draws 32 pixels a unit and ignores the take: corte says both.
        const { warnings } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ warnings: Schema.Array(Schema.String) }),
        )(plan.answer)
        expect(warnings.some((warning) => warning.includes("came out the same"))).toBe(true)
        expect(warnings.some((warning) => /enlarged 3\.13× from 32×32/.test(warning))).toBe(true)

        const chosen = yield* corte(film, ["generate", "images", "assets/pictures.json", "--choose", "3=2", "--json"])
        expect(chosen.answer).toMatchObject({ ok: true, generated: 0, kept: 5 })
        expect(chosen.answer).not.toHaveProperty("next")
        expect(yield* fs.exists(path.join(film, "assets/green.png"))).toBe(true)
        expect(JSON.parse(yield* fs.readFileString(path.join(film, "assets/pictures.json"))).images[2]).toMatchObject({
          takes: 2,
          take: 2,
        })
        const credits = yield* fs.readFileString(path.join(film, "assets/CREDITS.md"))
        expect(credits).toMatch(
          /\| `green\.png` \| Generated with the test painter on [-\d]+, take 2\..* \| Cut to 100×100 from 32×32, enlarged 3\.13× \|/,
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    180_000,
  )

  it.effect(
    "a plan: every picture credited, a failure reported beside what was made, takes kept apart, and the command to choose",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const film = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(path.join(film, "assets"))
        const program = yield* painter(film)
        yield* fs.writeFileString(
          path.join(film, "assets/pictures.json"),
          JSON.stringify({
            size: "100x100",
            images: [
              { prompt: "a red kite", output: "assets/a/hero.png", takes: 2 },
              { prompt: "a blue kite", output: "assets/b/hero.png", takes: 2 },
              { prompt: "a green kite", output: "assets/green.png" },
              { prompt: "a yellow kite", output: "assets/yellow.png" },
              { prompt: "a broken kite", output: "assets/broken.png" },
            ],
          }),
        )
        const plan = yield* corte(film, ["generate", "images", "assets/pictures.json", "--with", program, "--json"])
        expect(plan.code).not.toBe(0)
        expect(plan.lines).toBe(1)
        expect(plan.answer).toMatchObject({
          ok: false,
          generated: 6,
          failed: 1,
          choose: [1, 2],
          next: `corte generate images assets/pictures.json --with ${program} --json --choose 1=<n> --choose 2=<n>`,
        })
        const { pictures } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ pictures: Schema.Array(Schema.Struct({ output: Schema.String, ok: Schema.Boolean })) }),
        )(plan.answer)
        // Two images named hero.png keep their takes apart.
        expect(pictures.map((picture) => picture.output)).toEqual(
          expect.arrayContaining(["out/takes/1-hero-1.png", "out/takes/2-hero-1.png"]),
        )
        expect(pictures.filter((picture) => !picture.ok).map((picture) => picture.output)).toEqual([
          "assets/broken.png",
        ])
        const credits = yield* fs.readFileString(path.join(film, "assets/CREDITS.md"))
        expect(credits).toContain("| `green.png` |")
        expect(credits).toContain("| `yellow.png` |")
      }).pipe(Effect.scoped, Effect.provide(services)),
    180_000,
  )

  it.effect(
    "refuses, before making anything, a plan whose images would share a file, and takes past the last",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const film = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(path.join(film, "assets"))
        const program = yield* painter(film)
        yield* fs.writeFileString(
          path.join(film, "assets/pictures.json"),
          JSON.stringify({
            images: [{ prompt: "a red kite over the sea at dawn" }, { prompt: "a red kite over the sea at dusk" }],
          }),
        )
        const plan = yield* corte(film, ["generate", "images", "assets/pictures.json", "--with", program, "--json"])
        expect(plan).toMatchObject({
          lines: 1,
          answer: {
            ok: false,
            code: "generate_error",
            message: "Images 1 and 2 of the plan would both be written to assets/img/a-red-kite-over-the-sea.png",
            next: `give image 2 an "output" of its own`,
          },
        })
        expect(yield* fs.exists(path.join(film, "out"))).toBe(false)

        // A picture asked for at another image's take path clashes too.
        yield* fs.writeFileString(
          path.join(film, "assets/pictures.json"),
          JSON.stringify({
            images: [
              { prompt: "a hero", output: "assets/hero.png", takes: 2 },
              { prompt: "a villain", output: "out/takes/1-hero-1.png" },
            ],
          }),
        )
        const takeClash = yield* corte(film, [
          "generate",
          "images",
          "assets/pictures.json",
          "--with",
          program,
          "--json",
        ])
        expect(takeClash.answer).toMatchObject({
          ok: false,
          message: "Images 1 and 2 of the plan would both be written to out/takes/1-hero-1.png",
        })
        expect(yield* fs.exists(path.join(film, "out"))).toBe(false)

        const takes = yield* corte(film, [
          "generate",
          "image",
          "a kite",
          "--with",
          program,
          "--take",
          "99",
          "--takes",
          "2",
          "--json",
        ])
        expect(takes.answer).toMatchObject({ ok: false, code: "generate_error", next: "start lower: --take 98" })
        expect(yield* fs.exists(path.join(film, "out"))).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(services)),
    120_000,
  )

  it.effect(
    "finds a plan's program from the film's folder, wherever the command runs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const outside = yield* fs.makeTempDirectoryScoped()
        const film = path.join(outside, "film")
        yield* fs.makeDirectory(path.join(film, "assets"), { recursive: true })
        yield* painter(film)
        yield* fs.writeFileString(
          path.join(film, "assets/pictures.json"),
          JSON.stringify({
            with: "./painter",
            size: "100x100",
            images: [{ prompt: "a kite", output: "assets/kite.png" }],
          }),
        )
        const plan = yield* corte(outside, ["generate", "images", "film/assets/pictures.json", "--json"])
        expect(plan).toMatchObject({ code: 0, answer: { ok: true, generated: 1 } })
        expect(yield* fs.exists(path.join(film, "assets/kite.png"))).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(services)),
    120_000,
  )

  it.effect(
    "never writes a sheet over the picture it shows",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const film = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(path.join(film, "assets"))
        const program = yield* painter(film)
        // A plan's sheet is named after the plan: here, the file its one picture goes to.
        yield* fs.writeFileString(
          path.join(film, "assets/hero.json"),
          JSON.stringify({
            with: program,
            size: "100x100",
            images: [{ prompt: "a kite", output: "out/sheets/hero.png" }],
          }),
        )
        const made = yield* corte(film, ["generate", "images", "assets/hero.json", "--json"])
        expect(made.answer).toMatchObject({ ok: true, sheet: "out/sheets/hero-sheet.png" })
        expect(Generate.pngSize(yield* fs.readFile(path.join(film, "out/sheets/hero.png")))).toEqual({
          width: 100,
          height: 100,
        })
      }).pipe(Effect.scoped, Effect.provide(services)),
    120_000,
  )

  it.effect(
    "never hands back another prompt's takes, when two prompts start alike",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const film = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(path.join(film, "assets"))
        const program = yield* painter(film)
        const Answer = Schema.Struct({
          sheet: Schema.String,
          takes: Schema.Array(Schema.Struct({ file: Schema.String })),
        })
        const run = (prompt: string) =>
          corte(film, [
            "generate",
            "image",
            prompt,
            "--size",
            "100x100",
            "--with",
            program,
            "--takes",
            "2",
            "--json",
          ]).pipe(Effect.flatMap(({ answer }) => Schema.decodeUnknownEffect(Answer)(answer)))
        const files = (answer: typeof Answer.Type) => [answer.sheet, ...answer.takes.map((take) => take.file)]
        // The same six first words, so the same slug; at once and one after the other.
        const prompts = [
          "Image 1 is the model sheet of Clac waving",
          "Image 1 is the model sheet of Clac running",
          "Image 1 is the model sheet of Clac sleeping",
        ]
        const [waving, running] = yield* Effect.forEach(prompts.slice(0, 2), run, { concurrency: 2 })
        const sleeping = yield* run(prompts[2] ?? "")
        const answers = [waving, running, sleeping].filter((answer) => answer !== undefined)
        expect(answers).toHaveLength(3)
        const all = answers.flatMap(files)
        expect(new Set(all).size).toBe(all.length)
        for (const file of all) expect(yield* fs.exists(path.join(film, file))).toBe(true)
        // The takes of one request share its name with their sheet.
        for (const answer of answers) {
          const id = /-([\da-f]{8})-takes\.png$/.exec(answer.sheet)?.[1]
          expect(id).toBeDefined()
          for (const take of answer.takes) expect(take.file).toContain(`-${id}-`)
        }
        // The same request again names the same files.
        expect(files(yield* run(prompts[2] ?? ""))).toEqual(files(sleeping))
      }).pipe(Effect.scoped, Effect.provide(services)),
    180_000,
  )

  it.effect(
    "takes chosen from outside the film's folder come from the film's own out/takes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const outside = yield* fs.makeTempDirectoryScoped()
        yield* fs.makeDirectory(path.join(outside, "film", "assets"), { recursive: true })
        const program = yield* painter(outside)
        const ask = [
          "generate",
          "image",
          "a lantern",
          "--size",
          "100x100",
          "--output",
          "film/assets/lantern.png",
          "--with",
          program,
        ]
        const takes = yield* corte(outside, [...ask, "--takes", "2", "--json"])
        expect(takes.answer).toMatchObject({
          ok: true,
          takes: [
            { file: expect.stringMatching(/^film\/out\/takes\/lantern-[\da-f]{8}-1\.png$/) },
            { file: expect.stringMatching(/^film\/out\/takes\/lantern-[\da-f]{8}-2\.png$/) },
          ],
        })
        const pick = yield* corte(outside, [...ask, "--take", "2", "--json"])
        expect(pick.answer).toMatchObject({ ok: true, output: "film/assets/lantern.png", generated: false, take: 2 })
      }).pipe(Effect.scoped, Effect.provide(services)),
    120_000,
  )

  it.effect(
    "fails in one JSON object, with its code and the command that fixes it",
    () =>
      Effect.gen(function* () {
        const film = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const failed = yield* corte(film, ["generate", "image", "a red kite", "--with", "openai", "--json"])
        expect(failed).toMatchObject({
          lines: 1,
          answer: {
            ok: false,
            code: "generate_error",
            message: "OpenAI needs an API key",
            next: "export OPENAI_API_KEY=…",
          },
        })
        expect(failed.code).not.toBe(0)
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000,
  )

  it.effect(
    "timeline: a film's shots and sounds to the frame and to the second, and where a transition blends",
    () =>
      Effect.gen(function* () {
        const root = fileURLToPath(new URL("..", import.meta.url))
        const { answer, code } = yield* corte(root, ["timeline", "tests/fixtures/film.ts", "--json"])
        expect(code).toBe(0)
        // Blue starts at 1.05 s, so it's on screen from frame 10, and its fade is centred on 1 s. Of its
        // four ticks and its line, only the first tick is heard: the one stopped as it starts, the one
        // past the end, and the muted tick and line aren't. The music is faded for the rest of Blue.
        expect(answer).toEqual({
          ok: true,
          video: { width: 40, height: 20, fps: 10, durationInFrames: 14 },
          scenes: [
            {
              name: "Red",
              startFrame: 0,
              durationInFrames: 10,
              startSeconds: 0,
              endSeconds: 1.05,
              length: { holds: "atLeast", seconds: 1, overSeconds: 0.05 },
            },
            {
              name: "Blue",
              startFrame: 10,
              durationInFrames: 4,
              transition: { kind: "fade", startFrame: 8, durationInFrames: 4 },
              startSeconds: 1.05,
              endSeconds: 1.35,
              length: { holds: "exactly", seconds: 0.3 },
            },
          ],
          overlays: [
            {
              key: "badge",
              view: "Badge",
              shot: "Blue",
              startFrame: 10,
              endFrame: 14,
              startSeconds: 1.05,
              endSeconds: 1.35,
            },
          ],
          nests: [],
          sounds: [
            { startFrame: 10, endFrame: 11, startSeconds: 1.05, endSeconds: 1.1, role: "effects", source: "tick" },
          ],
          silences: [],
          strips: [{ kind: "voice", name: "fixture/Narrator", gain: 1, pan: 0, filters: [] }],
          changes: [
            {
              target: "music",
              change: "Fade",
              startFrame: 10,
              endFrame: 14,
              startSeconds: 1.05,
              endSeconds: 1.35,
              does: "fade to 0.5 over 0.1 s",
              to: 0.5,
              overSeconds: 0.1,
              releaseSeconds: 0,
            },
          ],
          warnings: [{ frame: 13, message: expect.stringContaining("isn't heard") }],
        })
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000,
  )

  it.effect(
    "timeline: the silences between lines, to the frame and to the second, and what plays under each",
    () =>
      Effect.gen(function* () {
        const root = fileURLToPath(new URL("..", import.meta.url))
        const { answer, code } = yield* corte(root, ["timeline", "tests/fixtures/beats.ts", "--json"])
        expect(code).toBe(0)
        // Two lines said over each other are one stretch of talk; a pause that holds no frame isn't a
        // silence; nothing before the first line or after the last is between lines.
        expect(answer).toMatchObject({
          silences: [
            {
              startFrame: 1,
              endFrame: 6,
              startSeconds: 0.1,
              endSeconds: 0.6,
              frames: 5,
              seconds: 0.5,
              after: { speaker: "ANA", caption: "One." },
              before: { speaker: "ANA", caption: "Two." },
              under: [],
            },
            {
              startFrame: 8,
              endFrame: 12,
              startSeconds: 0.75,
              endSeconds: 1.2,
              frames: 4,
              seconds: 0.45,
              after: { speaker: "BETO", caption: "Over." },
              before: { speaker: "ANA", caption: "Three." },
              under: [{ role: "music", source: "bed" }],
            },
          ],
        })
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000,
  )

  it.effect(
    "timeline: the nests a film lays out, and with --nest, one nest's own",
    () =>
      Effect.gen(function* () {
        const root = fileURLToPath(new URL("..", import.meta.url))
        const film = yield* corte(root, ["timeline", "tests/fixtures/nest.ts", "--json"])
        expect(film.code).toBe(0)
        expect(film.answer).toMatchObject({
          video: { width: 40, height: 20, fps: 10, durationInFrames: 30 },
          nests: [
            { name: "inset", width: 20, height: 20, durationInFrames: 15, seconds: 1.5, scenes: ["Red", "Blue"] },
          ],
        })
        const nest = yield* corte(root, ["timeline", "tests/fixtures/nest.ts", "--nest", "inset", "--json"])
        expect(nest.code).toBe(0)
        expect(nest.answer).toMatchObject({
          video: { width: 20, height: 20, fps: 10, durationInFrames: 15 },
          scenes: [
            { name: "Red", startFrame: 0, durationInFrames: 10 },
            { name: "Blue", startFrame: 10, durationInFrames: 5 },
          ],
          nests: [],
        })
        // A nest's scene, asked for on the film, names the nest.
        const elsewhere = yield* corte(root, [
          "frame",
          "tests/fixtures/nest.ts",
          "--scene",
          "Blue",
          "--at",
          "0",
          "--output",
          "out/never.png",
          "--json",
        ])
        expect(elsewhere.code).not.toBe(0)
        expect(elsewhere.answer).toMatchObject({ ok: false, message: expect.stringContaining("--nest inset") })
        const unknown = yield* corte(root, ["timeline", "tests/fixtures/nest.ts", "--nest", "nope", "--json"])
        expect(unknown.code).not.toBe(0)
        expect(unknown.answer).toMatchObject({ ok: false, message: expect.stringContaining("Available: inset") })
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000,
  )

  it.effect(
    "a film that hands Effect a non-Effect is answered, not exited in silence",
    () =>
      Effect.gen(function* () {
        const root = fileURLToPath(new URL("..", import.meta.url))
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${root}/out`, { recursive: true })
        // Inside the repo, so the film finds corte. The type checker refuses the thunk, and the
        // CLI runs a film without type-checking it.
        const folder = yield* fs.makeTempDirectoryScoped({ directory: `${root}/out` })
        yield* fs.writeFileString(
          `${folder}/Film.ts`,
          [
            'import { Effect, Schema } from "effect"',
            'import { Composition, Film, Video } from "corte-video"',
            'const Props = Schema.Struct({ title: Schema.String.pipe(Schema.withDecodingDefaultKey(() => "Hi")) })',
            "const Title = Video.view({",
            '  name: "Title",',
            "  props: Props,",
            '  view: (h, { title }) => h.label.geometry({ at: { x: 0, y: 0 }, anchor: { y: "baseline" } }).children(title),',
            "})",
            "export default Composition.entry(",
            "  Film.composition({",
            "    video: { width: 40, height: 20, fps: 10 },",
            "    props: Props,",
            '    timeline: (props) => Film.shot(Title, Effect.succeed(props), { length: "1 second" }),',
            "  }),",
            ")",
          ].join("\n"),
        )
        const { answer, code } = yield* corte(folder, [
          "frame",
          "Film.ts",
          "--at",
          "0",
          "--output",
          "never.png",
          "--json",
        ])
        expect(code).not.toBe(0)
        expect(answer).toMatchObject({
          ok: false,
          code: "not_an_effect",
          message: expect.stringContaining("withDecodingDefaultKey"),
          next: "bunx tsc --noEmit",
        })
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000,
  )

  it.effect(
    "frame and strip write the format the output's name asks for, and say what a JPEG couldn't keep",
    () =>
      Effect.gen(function* () {
        const root = fileURLToPath(new URL("..", import.meta.url))
        const fs = yield* FileSystem.FileSystem
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        yield* fs.makeDirectory(`${root}/out`, { recursive: true })
        const folder = yield* fs.makeTempDirectoryScoped({ directory: `${root}/out` })
        // Red on the right half, nothing on the left: half the frame is transparent.
        yield* fs.writeFileString(
          `${folder}/Film.ts`,
          [
            'import { Effect } from "effect"',
            'import { Composition, Film, Video } from "corte-video"',
            "const Half = Video.view({",
            '  name: "Half",',
            '  view: (h) => h.rect.geometry({ at: { x: 20, y: 0 }, width: 20, height: 20 }).style({ fill: "#E05050" }),',
            "})",
            "export default Composition.entry(",
            "  Film.composition({",
            "    video: { width: 40, height: 20, fps: 10 },",
            '    timeline: () => Film.shot(Half, Effect.void, { length: "1 second" }),',
            "  }),",
            ")",
          ].join("\n"),
        )
        const frame = (output: string, ...more: ReadonlyArray<string>) =>
          corte(folder, ["frame", "Film.ts", "--at", "0", "--output", output, ...more, "--json"])

        const jpeg = yield* frame("half.jpg", "--quality", "90")
        expect(jpeg).toMatchObject({
          code: 0,
          answer: { ok: true, format: "jpeg", width: 40, height: 20, warnings: [expect.stringContaining("50.0%")] },
        })
        const jpegBytes = yield* fs.readFile(`${folder}/half.jpg`)
        expect([...jpegBytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff])
        expect(jpeg.answer).toMatchObject({ bytes: jpegBytes.length })
        // The transparent half shows black, as an MP4 shows it; the red half stays red.
        const decoded = yield* spawner
          .spawn(
            ChildProcess.make("ffmpeg", [
              "-v",
              "error",
              "-i",
              `${folder}/half.jpg`,
              "-f",
              "rawvideo",
              "-pix_fmt",
              "rgb24",
              "-",
            ]),
          )
          .pipe(Effect.flatMap((child) => Stream.runCollect(child.stdout)))
        const rgb = new Uint8Array([...decoded].flatMap((chunk) => [...chunk]))
        const pixel = (x: number, y: number) => [...rgb.subarray((y * 40 + x) * 3, (y * 40 + x) * 3 + 3)]
        expect(Math.max(...pixel(5, 10))).toBeLessThan(16)
        const [red = 0, green = 0, blue = 0] = pixel(35, 10)
        expect(red).toBeGreaterThan(200)
        expect(Math.max(green, blue)).toBeLessThan(110)

        // A WebP keeps the transparency, so there's nothing to say.
        const webp = yield* frame("half.webp")
        expect(webp.answer).toMatchObject({ ok: true, format: "webp", warnings: [] })
        const webpBytes = yield* fs.readFile(`${folder}/half.webp`)
        expect(new TextDecoder().decode(webpBytes.subarray(8, 12))).toBe("WEBP")

        // A PNG has no quality to give: the command again, as a JPEG.
        const lossless = yield* frame("half.png", "--quality", "50")
        expect(lossless.code).not.toBe(0)
        expect(lossless.answer).toMatchObject({
          ok: false,
          code: "lossless_error",
          next: "corte frame Film.ts --at 0 --output half.jpg --quality 50 --json",
        })

        const sheet = yield* corte(folder, ["strip", "Film.ts", "--samples", "2", "--output", "sheet.jpg", "--json"])
        expect(sheet.answer).toMatchObject({ ok: true, format: "jpeg", warnings: [] })
        expect([...(yield* fs.readFile(`${folder}/sheet.jpg`)).subarray(0, 2)]).toEqual([0xff, 0xd8])
      }).pipe(Effect.scoped, Effect.provide(services)),
    120_000,
  )

  it.effect(
    "a frame past its scene that counts from the film's start asks if the scene's own was meant, and gives it",
    () =>
      Effect.gen(function* () {
        const root = fileURLToPath(new URL("..", import.meta.url))
        // Frame 12 counted from the film's start is Blue's frame 2.
        const at = ["tests/fixtures/film.ts", "--scene", "Blue", "--at", "12", "--output", "out/never.png", "--json"]
        const outside = yield* corte(root, ["frame", ...at])
        expect(outside.code).not.toBe(0)
        expect(outside.answer).toEqual({
          ok: false,
          code: "frame_error",
          reason: "outside_scene_error",
          message:
            'Frame 12 is outside scene "Blue" [0, 4). A scene\'s frames count from its start: did you mean its frame 2, which is frame 12 counted from the start of the whole?',
          next: "corte frame tests/fixtures/film.ts --scene Blue --at 2 --output out/never.png --json",
        })
        // In a strip, only that frame changes; the others keep counting from the scene's start.
        const strip = yield* corte(root, [
          "strip",
          "tests/fixtures/film.ts",
          "--scene=Blue",
          "--frames",
          "1,12",
          "--output",
          "out/never.png",
          "--json",
        ])
        expect(strip.answer).toMatchObject({
          next: "corte strip tests/fixtures/film.ts --scene=Blue --frames 1,2 --output out/never.png --json",
        })
        // Red starts the film: counted from either start, 12 is past it, and nothing is guessed.
        const past = yield* corte(root, ["frame", ...at.map((word) => (word === "Blue" ? "Red" : word))])
        expect(past.answer).toMatchObject({ ok: false, message: 'Frame 12 is outside scene "Red" [0, 10)' })
        expect(past.answer).not.toHaveProperty("next")
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000,
  )

  it.effect(
    "frame: where each view landed, and a crop round the views named, wherever they moved",
    () =>
      Effect.gen(function* () {
        const root = fileURLToPath(new URL("..", import.meta.url))
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${root}/out`, { recursive: true })
        const folder = yield* fs.makeTempDirectoryScoped({ directory: `${root}/out` })
        const shot = (at: string, ...more: ReadonlyArray<string>) =>
          corte(root, [
            "frame",
            "tests/fixtures/views.ts",
            "--at",
            at,
            "--output",
            `${folder}/f.png`,
            ...more,
            "--json",
          ])
        // Each instance by its view and the node its root is: the arm 10 px along at frame 5, its two
        // hands told apart by where they are.
        const placed = yield* shot("5")
        expect(placed.answer).toMatchObject({
          ok: true,
          width: 320,
          height: 180,
          views: [
            { view: "Stage", node: "r", box: { left: 0, top: 0, right: 320, bottom: 180 } },
            { view: "Arm", node: "r.1", box: { left: 10, top: 50, right: 170, bottom: 70 } },
            { view: "Hand", node: "r.1.1", box: { left: 110, top: 50, right: 130, bottom: 70 } },
            { view: "Hand", node: "r.1.2", box: { left: 150, top: 50, right: 170, bottom: 70 } },
          ],
        })
        // Both hands up close, with a margin, scaled up to be seen; the arm has moved on at frame 9.
        const hands = yield* shot("9", "--focus", "Hand")
        expect(hands.answer).toMatchObject({
          width: 76 * 7,
          height: 36 * 7,
          focus: { views: ["Hand"], crop: { left: 110, top: 42, right: 186, bottom: 78 }, scale: 7 },
        })
        const png = yield* fs.readFile(`${folder}/f.png`)
        const size = new DataView(png.buffer, png.byteOffset)
        expect([size.getUint32(16), size.getUint32(20)]).toEqual([76 * 7, 36 * 7])
        // Through a fade and an overlay, as a film composes them: each shot's view, and the badge over the second.
        const fade = yield* corte(root, ["inspect", "tests/fixtures/film.ts", "--at", "9", "--json"])
        expect(fade.answer).toMatchObject({ views: [{ view: "Red" }, { view: "Blue" }, { view: "Badge" }] })
        // A view the frame doesn't draw names those it does.
        const foot = yield* shot("5", "--focus", "Hand,Foot")
        expect(foot.code).not.toBe(0)
        expect(foot.answer).toMatchObject({
          ok: false,
          code: "focus_error",
          message: 'Frame 5 shows no "Foot". The views it shows: Stage, Arm, Hand',
        })
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000,
  )

  it.effect(
    "frame: views a root element doesn't name, what strokes paint, what's off the frame or paints nothing, and nests'",
    () =>
      Effect.gen(function* () {
        const root = fileURLToPath(new URL("..", import.meta.url))
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${root}/out`, { recursive: true })
        const folder = yield* fs.makeTempDirectoryScoped({ directory: `${root}/out` })
        const shot = (...more: ReadonlyArray<string>) =>
          corte(root, [
            "frame",
            "tests/fixtures/views-wrapped.ts",
            "--at",
            "3",
            "--output",
            `${folder}/f.png`,
            ...more,
            "--json",
          ])
        // A view returning another starts on the same node; one returning a window of time, one a
        // stack stretches, and a stroke's reach, as they're drawn; one off the frame, where it is.
        const placed = yield* shot()
        expect(placed.answer).toMatchObject({
          views: [
            { view: "Root", node: "r", box: { left: -50, top: 10, right: 520, bottom: 170 } },
            { view: "Stage", node: "r.0", box: { left: 10, top: 10, right: 30, bottom: 30 } },
            { view: "Shadow", node: "r.0", box: { left: 10, top: 10, right: 30, bottom: 30 } },
            { view: "Timed", node: "r.1", box: { left: 50, top: 10, right: 70, bottom: 30 } },
            { view: "Bar", node: "r.2.0", box: { left: 100, top: 10, right: 140, bottom: 20 } },
            { view: "Ring", node: "r.3", box: { left: 180, top: 30, right: 240, bottom: 90 } },
            { view: "Gone", node: "r.4", box: { left: 500, top: 50, right: 520, bottom: 70 } },
            { view: "Caster", node: "r.6.0", box: { left: -50, top: 120, right: 70, bottom: 140 } },
            { view: "Clipped", node: "r.7.0", box: { left: 10, top: 150, right: 130, bottom: 170 } },
          ],
        })
        const stage = yield* shot("--focus", "Stage")
        expect(stage.answer).toMatchObject({ focus: { crop: { left: 2, top: 2, right: 38, bottom: 38 } } })
        const ring = yield* shot("--focus", "Ring")
        expect(ring.answer).toMatchObject({ focus: { crop: { left: 172, top: 22, right: 248, bottom: 98 } } })
        // Wholly off the frame, nothing of it is there to see.
        const gone = yield* shot("--focus", "Gone")
        expect(gone.answer).toMatchObject({
          ok: false,
          code: "focus_error",
          message:
            'Frame 3 shows no "Gone". The views it shows: Root, Stage, Shadow, Timed, Bar, Ring, Caster, Clipped',
        })
        // Off the frame itself, its shadow, cast by the group around it, is on it.
        const caster = yield* shot("--focus", "Caster")
        expect(caster.answer).toMatchObject({ focus: { crop: { left: 0, top: 111, right: 79, bottom: 149 } } })
        // A clip cuts before its group's shadow casts: the shadow past the clip is in the crop.
        const clipped = yield* shot("--focus", "Clipped")
        expect(clipped.answer).toMatchObject({ focus: { crop: { left: 0, top: 135, right: 145, bottom: 180 } } })
        // A view that paints nothing, without fill or faded out, isn't on the frame at all.
        const ghost = yield* shot("--focus", "Ghost")
        expect(ghost.answer).toMatchObject({ ok: false, code: "focus_error" })
        // One nest played twice: each copy of a view in it where that copy is.
        const twice = yield* corte(root, ["inspect", "tests/fixtures/views-nest.ts", "--at", "2", "--json"])
        expect(twice.answer).toMatchObject({
          views: [
            { view: "Wall", node: "r", box: { left: 0, right: 60 } },
            { view: "Card", node: "r.0.0.0.0.0", box: { left: 0, right: 20 } },
            { view: "Face", node: "r.0.0.0.0.0", box: { left: 0, right: 20 } },
            { view: "Card", node: "r.1.0.0.0.0", box: { left: 40, right: 60 } },
            { view: "Face", node: "r.1.0.0.0.0", box: { left: 40, right: 60 } },
          ],
        })
        // The view that plays a nest holds what the nest draws, in its place.
        const nest = yield* corte(root, ["inspect", "tests/fixtures/nest.ts", "--at", "2", "--json"])
        expect(nest.answer).toMatchObject({
          views: [
            { view: "Screen", node: "r.0", box: { left: 10, top: 0, right: 30, bottom: 20 } },
            { view: "Red", node: "r.0.0.0.0.0" },
          ],
        })
      }).pipe(Effect.scoped, Effect.provide(services)),
    60_000,
  )

  it.effect(
    "motion: where a view went, a jump told from a cut, and what a sparse look can't be sure of",
    () =>
      Effect.gen(function* () {
        const root = fileURLToPath(new URL("..", import.meta.url))
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${root}/out`, { recursive: true })
        const folder = yield* fs.makeTempDirectoryScoped({ directory: `${root}/out` })
        const motion = (...more: ReadonlyArray<string>) =>
          corte(root, ["motion", "tests/fixtures/motion.ts", ...more, "--json"])

        const all = yield* motion("--view", "Ball,Post,Bird,Kite,Moon", "--output", `${folder}/paths.webp`)
        expect(all.code).toBe(0)
        expect(all.answer).toMatchObject({
          ok: true,
          fps: 10,
          frames: { startFrame: 0, endFrame: 30, every: 1, sampled: 30 },
          cuts: [{ frame: 20, from: "Field", to: "Again" }],
          trail: { output: `${folder}/paths.webp`, format: "webp" },
          warnings: [],
        })
        const { views } = yield* Schema.decodeUnknownEffect(Schema.Struct({ views: Schema.Array(Motion.Motion) }))(
          all.answer,
        )
        const [ball, post, bird, kite, moon] = views
        // The ball's skip at frame 12 is a jump; the cut at 20 ends its path, and starts another.
        expect(ball?.paths.map(({ shot, startFrame, endFrame }) => [shot, startFrame, endFrame])).toEqual([
          ["Field", 0, 19],
          ["Again", 20, 29],
        ])
        expect(ball?.events).toEqual([
          {
            kind: "jump",
            frame: 12,
            path: 0,
            from: { x: 130, y: 140 },
            to: { x: 220, y: 140 },
            pixels: 90,
            around: 10,
          },
        ])
        expect(ball?.paths[0]?.samples[1]).toEqual({
          frame: 1,
          seconds: 0.1,
          box: { left: 20, top: 130, right: 40, bottom: 150 },
          center: { x: 30, y: 140 },
          onFrame: true,
          speed: 100,
        })
        // The post stands still, through the first shot only.
        expect(post).toMatchObject({ drawn: 20, paths: [{ travelled: 0, topSpeed: 0 }], events: [] })
        // The bird is drawn from frame 5 to 14; the kite flies off the frame's right edge at 7.
        expect(bird?.events).toEqual([
          { kind: "enters", frame: 5, path: 0, from: "nowhere" },
          { kind: "exits", frame: 15, path: 0, to: "nowhere" },
        ])
        expect(kite?.events).toEqual([{ kind: "exits", frame: 7, path: 0, to: "offFrame" }])
        // Inside a group scaled twice: in the frame's pixels, twice where its view put it.
        expect(moon?.paths[0]?.samples[0]?.center).toEqual({ x: 40, y: 40 })
        expect(moon?.paths[0]?.travelled).toBe(38)
        const written = yield* fs.readFile(`${folder}/paths.webp`)
        expect(new TextDecoder().decode(written.subarray(8, 12))).toBe("WEBP")

        // Every 4 frames: the bird's coming and going known to within 4 frames, and said so.
        const sparse = yield* motion("--view", "Bird", "--every", "4")
        expect(sparse.answer).toMatchObject({
          frames: { every: 4, sampled: 8 },
          views: [
            {
              events: [
                { kind: "enters", frame: 8, within: [5, 8] },
                { kind: "exits", frame: 16, within: [13, 16] },
              ],
            },
          ],
          warnings: [expect.stringContaining("every 4 frames")],
        })

        // Every 6 frames: the cut is still at frame 20, where the shot starts, not at the sample after.
        const sixth = yield* motion("--view", "Ball", "--every", "6")
        expect(sixth.answer).toMatchObject({ cuts: [{ frame: 20, from: "Field", to: "Again" }] })

        // One shot, and part of it.
        const part = yield* motion("--view", "Ball", "--scene", "Field", "--range", "10:15")
        expect(part.answer).toMatchObject({
          frames: { startFrame: 10, endFrame: 15, sampled: 5 },
          cuts: [],
          views: [{ paths: [{ startFrame: 10, endFrame: 14 }], events: [{ kind: "jump", frame: 12 }] }],
        })

        // A name no frame draws: the views the run does draw.
        const missing = yield* motion("--view", "Bal")
        expect(missing.code).not.toBe(0)
        expect(missing.answer).toMatchObject({
          ok: false,
          code: "motion_error",
          message: expect.stringContaining("Field, Post, Ball, Kite, Moon, Bird, Again"),
        })
      }).pipe(Effect.scoped, Effect.provide(services)),
    120_000,
  )

  it.effect(
    "snapshot: approved frames survive a shot added before them, and a change is found where it is",
    () =>
      Effect.gen(function* () {
        const root = fileURLToPath(new URL("..", import.meta.url))
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(`${root}/out`, { recursive: true })
        const folder = yield* fs.makeTempDirectoryScoped({ directory: `${root}/out` })
        // Two shots at 10 fps, a second each: a ball rolling, and a ball on red. Revisions add a
        // shot before them, a square in the second, shorten it, rename it, or change the rate.
        const film = (
          revision: {
            readonly opening?: boolean
            readonly square?: boolean
            readonly second?: string
            readonly length?: string
            readonly fps?: number
          } = {},
        ) =>
          fs.writeFileString(
            `${folder}/Film.ts`,
            [
              'import { Effect } from "effect"',
              'import { Composition, Film, Video } from "corte-video"',
              "const Black = Video.view({",
              '  name: "Black",',
              '  view: (h) => h.rect.geometry({ width: 80, height: 40 }).style({ fill: "#000000" }),',
              "})",
              "const Roll = Video.view({",
              '  name: "Roll",',
              "  reads: { time: Video.Time },",
              "  view: (h) =>",
              "    h.group(",
              '      h.rect.geometry({ width: 80, height: 40 }).style({ fill: "#202040" }),',
              '      h.ellipse.geometry({ at: { x: 5 + 7 * h.reads.time.frame, y: 20 }, anchor: "center", width: 8, height: 8 }).style({ fill: "#F0F0F0" }),',
              "    ),",
              "})",
              "const Red = Video.view({",
              `  name: ${JSON.stringify(revision.second ?? "Red")},`,
              "  view: (h) =>",
              "    h.group(",
              '      h.rect.geometry({ width: 80, height: 40 }).style({ fill: "#A02020" }),',
              revision.square === true
                ? '      h.rect.geometry({ at: { x: 60, y: 4 }, width: 10, height: 8 }).style({ fill: "#20E060" }),'
                : "",
              "    ),",
              "})",
              "export default Composition.entry(",
              "  Film.composition({",
              `    video: { width: 80, height: 40, fps: ${revision.fps ?? 10} },`,
              "    timeline: () =>",
              "      Effect.gen(function* () {",
              revision.opening === true ? '        yield* Film.shot(Black, Effect.sleep("0.5 seconds"))' : "",
              '        yield* Film.shot(Roll, Effect.sleep("1 second"))',
              `        yield* Film.shot(Red, Effect.sleep(${JSON.stringify(revision.length ?? "1 second")}))`,
              "      }),",
              "  }),",
              ")",
            ].join("\n"),
          )
        const snapshot = (...args: ReadonlyArray<string>) =>
          corte(folder, ["snapshot", ...args.slice(0, 1), "Film.ts", ...args.slice(1), "--json"])
        const check = () => snapshot("check", "--diffs", "diffs")

        // Approve two frames of each shot, by where they are in the film.
        yield* film()
        const saved = yield* snapshot("save", "--frames", "2,8,12,18")
        expect(saved.code).toBe(0)
        expect(saved.answer).toMatchObject({
          ok: true,
          folder: "snapshots/Film",
          approved: 4,
          saved: [
            {
              shot: "Roll",
              frame: 2,
              filmFrame: 2,
              file: expect.stringMatching(/^Roll@2\.[0-9a-f]{8}\.png$/),
              width: 80,
              height: 40,
              fps: 10,
            },
            { shot: "Roll", frame: 8, filmFrame: 8 },
            { shot: "Red", frame: 2, filmFrame: 12, file: expect.stringMatching(/^Red@2\.[0-9a-f]{8}\.png$/) },
            { shot: "Red", frame: 8, filmFrame: 18 },
          ],
        })
        expect(yield* check()).toMatchObject({
          code: 0,
          answer: { ok: true, counts: { unchanged: 4, changed: 0, missing: 0, incomparable: 0 } },
        })

        // A shot before them moves every frame 5 later; a square in the second shot changes it there only.
        yield* film({ opening: true, square: true })
        const edited = yield* check()
        expect(edited.code).not.toBe(0)
        expect(edited.answer).toMatchObject({
          ok: false,
          code: "snapshot_mismatch",
          counts: { unchanged: 2, changed: 2, missing: 0, incomparable: 0 },
          samples: [
            { status: "unchanged", filmFrame: 7, sample: { shot: "Roll", frame: 2 } },
            { status: "unchanged", filmFrame: 13, sample: { shot: "Roll", frame: 8 } },
            {
              status: "changed",
              filmFrame: 17,
              sample: { shot: "Red", frame: 2 },
              difference: { pixels: 0.025, box: { left: 60, top: 4, right: 70, bottom: 12 } },
              diff: expect.stringMatching(/^diffs\/Red@2\.[0-9a-f]{8}\.diff\.png$/),
            },
            { status: "changed", filmFrame: 23, sample: { shot: "Red", frame: 8 } },
          ],
        })
        const picture = (name: string) => `${folder}/snapshots/Film/${name}`
        const files = yield* fs.readDirectory(`${folder}/snapshots/Film`)
        const red2 = files.find((name) => name.startsWith("Red@2.")) ?? "Red@2"
        const diff = yield* fs.readFile(`${folder}/diffs/${red2.replace(/\.png$/, ".diff.png")}`)
        const size = new DataView(diff.buffer, diff.byteOffset)
        expect(size.getUint32(16)).toBeGreaterThan(80 * 3)
        // The approved frames weren't touched: a check never approves.
        expect((yield* check()).answer).toMatchObject({ counts: { changed: 2 } })
        // Nor does a save that fails on a frame: frame 99 isn't in the shot, so nothing is written.
        const approved = yield* fs.readFile(picture(red2))
        const failed = yield* snapshot("save", "--scene", "Red", "--frames", "2,99")
        expect(failed.code).not.toBe(0)
        expect(yield* fs.readFile(picture(red2))).toEqual(approved)
        expect((yield* fs.readDirectory(`${folder}/snapshots/Film`)).filter((name) => name.endsWith(".new"))).toEqual(
          [],
        )
        expect((yield* check()).answer).toMatchObject({ counts: { changed: 2 } })

        // Approve the square, as meant: saved again, by where the frames are now. A frame asked for
        // twice is approved once.
        const again = yield* snapshot("save", "--scene", "Red", "--frames", "2,8,2")
        expect(again.code).toBe(0)
        expect(again.answer).toMatchObject({ approved: 4, saved: [{ frame: 2 }, { frame: 8 }] })
        expect(again.answer).toHaveProperty("saved.length", 2)
        expect((yield* check()).answer).toMatchObject({ ok: true, counts: { unchanged: 4 } })

        // The second shot shortened: its frame 8 is past its end. Renamed: both are missing.
        yield* film({ opening: true, square: true, length: "0.5 seconds" })
        expect((yield* check()).answer).toMatchObject({
          counts: { unchanged: 3, missing: 1 },
          samples: [{}, {}, {}, { status: "missing", reason: "past_shot_end" }],
        })
        yield* film({ opening: true, square: true, second: "Crimson" })
        expect((yield* check()).answer).toMatchObject({
          counts: { unchanged: 2, missing: 2 },
          samples: [{}, {}, { status: "missing", reason: "shot_gone" }, { status: "missing", reason: "shot_gone" }],
        })
        // Cut on purpose: forget its frames, and the rest pass.
        const forgot = yield* snapshot("forget", "--scene", "Red")
        expect(forgot.answer).toMatchObject({ forgotten: ["Red@2", "Red@8"], approved: 2 })
        expect(yield* fs.exists(picture(red2))).toBe(false)
        expect((yield* check()).answer).toMatchObject({ ok: true, counts: { unchanged: 2 } })

        // Another rate is another film: not compared, and said why.
        yield* film({ opening: true, square: true, second: "Crimson", fps: 20 })
        expect((yield* check()).answer).toMatchObject({
          counts: { incomparable: 2 },
          samples: [{ status: "incomparable", differs: ["fps: 10 approved, 20 now"] }, {}],
        })

        // Nothing approved where a check looks.
        const none = yield* snapshot("check", "--snapshots", "elsewhere")
        expect(none.answer).toMatchObject({ ok: false, code: "no_snapshots_error" })
      }).pipe(Effect.scoped, Effect.provide(services)),
    120_000,
  )

  it.effect(
    "doctor: what this machine has, and how to get what's missing",
    () =>
      Effect.gen(function* () {
        const film = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        const { answer, code } = yield* corte(film, ["doctor", "--json"])
        expect(code).toBe(0)
        expect(answer).toMatchObject({
          ok: true,
          platform: yield* nativePlatform,
          can: { render: true, mp4Encoders: expect.arrayContaining(["libx264"]) },
        })
        const { checks } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            checks: Schema.Array(
              Schema.Struct({
                id: Schema.String,
                ok: Schema.Boolean,
                detail: Schema.String,
                for: Schema.String,
                next: Schema.optionalKey(Schema.String),
              }),
            ),
          }),
        )(answer)
        expect(checks.map((check) => check.id)).toEqual(
          expect.arrayContaining(["ffmpeg", "gpu", "hearing", "generate:openai", "generate:chatgpt", "blender", "uv"]),
        )
        expect(checks.find((check) => check.id === "generate:openai")).toMatchObject({
          ok: false,
          next: "export OPENAI_API_KEY=…",
        })
      }).pipe(Effect.scoped, Effect.provide(services)),
    120_000,
  )

  it.effect("rejects --encoder before loading a composition for a non-MP4 output", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const folder = yield* fs.makeTempDirectoryScoped()
      yield* fs.writeFileString(`${folder}/Film.ts`, 'throw new Error("unexpected composition load")')
      for (const extension of ["MOV", "webm", "gif", "wav"]) {
        const { code, answer } = yield* corte(folder, [
          "render",
          "Film.ts",
          "--encoder",
          "h264_nvenc",
          "--output",
          `preview.${extension}`,
          "--json",
        ])
        expect(code).toBe(1)
        expect(answer).toMatchObject({
          ok: false,
          code: "encoder_error",
          reason: "encoder_requires_mp4_error",
          message: expect.stringContaining(`preview.${extension}`),
        })
      }
    }).pipe(Effect.scoped, Effect.provide(services)),
  )

  it.live("doctor accepts a working hardware encoder and rules out one that cannot write", () =>
    Effect.gen(function* () {
      const actual = yield* ChildProcessSpawner.ChildProcessSpawner
      // Simulate an FFmpeg build with two hardware encoder names. Use the real software encoder
      // for the functioning one so the probe can run on hosts without either device.
      const spawner: ChildProcessSpawner.ChildProcessSpawner["Service"] = {
        ...actual,
        string: (command, options) =>
          command._tag === "StandardCommand" && command.command === "ffmpeg" && command.args.includes("-encoders")
            ? Effect.succeed(" V....D h264_videotoolbox    Apple VideoToolbox\n V....D h264_nvenc    NVIDIA NVENC\n")
            : actual.string(command, options),
        spawn: (command) =>
          command._tag === "StandardCommand" && command.command === "ffmpeg"
            ? actual.spawn(
                ChildProcess.make(
                  command.command,
                  command.args.map((arg) =>
                    arg === "h264_videotoolbox" ? "libx264" : arg === "h264_nvenc" ? "unsupported_encoder" : arg,
                  ),
                  command.options,
                ),
              )
            : actual.spawn(command),
      }
      const found = yield* Doctor.checks.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
      expect(found.mp4Encoders).toEqual(["h264_videotoolbox"])
      expect(found.checks.find((check) => check.id === "ffmpeg")).toMatchObject({
        ok: true,
        detail: expect.stringContaining("use --encoder h264_videotoolbox"),
      })
    }).pipe(Effect.provide(withGpu)),
  )

  it.effect(
    "check: --scene and --range check only the selected frames",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const folder = yield* fs.makeTempDirectoryScoped()
        const inter = fileURLToPath(new URL("./fixtures/JetBrainsMono-Medium.ttf", import.meta.url))
        yield* fs.writeFileString(
          `${folder}/Film.ts`,
          [
            'import { Effect } from "effect"',
            'import { Assets, Composition, Film, Video } from "corte-video"',
            `const Font = Assets.font("Mono", new URL(${JSON.stringify(`file://${inter}`)}))`,
            'const Missing = Assets.font("Missing", new URL("file:///nonexistent.ttf"))',
            "const Broken = Video.view({",
            '  name: "Broken",',
            "  reads: { time: Video.Time },",
            "  view: (h) => {",
            '    if (h.reads.time.frame === 2) throw new Error("Shot one fails")',
            '    return h.label.geometry({ at: { x: 4, y: 20 }, anchor: { y: "baseline" } }).style({ font: Missing }).children("bad")',
            "  },",
            "})",
            "const Lot = Video.view({",
            '  name: "Lot",',
            '  view: (h) => h.rect.geometry({ width: 80, height: 40 }).style({ fill: "#112233" }),',
            "})",
            "const Tail = Video.view({",
            '  name: "Tail",',
            "  view: (h) =>",
            '    h.label.geometry({ at: { x: 60, y: 20 }, anchor: { y: "baseline" } }).style({ font: Font, fontSize: 16 }).children("Overflowing"),',
            "})",
            "export default Composition.entry(",
            "  Film.composition({",
            "    video: { width: 80, height: 40, fps: 10 },",
            "    assets: { fonts: [Font] },",
            "    timeline: () =>",
            "      Effect.gen(function* () {",
            '        yield* Film.shot(Broken, Effect.sleep("1 second"))',
            '        yield* Film.shot(Lot, Effect.sleep("1 second"))',
            '        yield* Film.shot(Tail, Effect.sleep("1 second"))',
            "      }),",
            "  }),",
            ")",
          ].join("\n"),
        )

        // Checking the clean shot passes even though Broken fails on frame 2.
        const lot = yield* corte(folder, ["check", "Film.ts", "--scene", "Lot", "--json"])
        expect(lot.code).toBe(0)
        expect(lot.answer).toEqual({
          ok: true,
          frames: 10,
          startFrame: 10,
          endFrame: 20,
          undeclared: [],
          broken: [],
          picture: [],
          footage: [],
        })

        // Checking a range across Lot and Tail finds only Tail's off-frame text within that range.
        const ranged = yield* corte(folder, ["check", "Film.ts", "--range", "1.5s:2.5s", "--json"])
        expect(ranged.code).toBe(0)
        expect(ranged.answer).toMatchObject({
          ok: true,
          frames: 10,
          startFrame: 15,
          endFrame: 25,
          undeclared: [],
          broken: [],
          picture: [{ code: "text_off_frame", shot: "Tail", firstFrame: 20, lastFrame: 24, frames: 5 }],
        })

        // Checking a range inside Broken fails with check_failed and reports the selected span.
        const broken = yield* corte(folder, ["check", "Film.ts", "--scene", "Broken", "--range", "0s:0.5s", "--json"])
        expect(broken.code).not.toBe(0)
        expect(broken.answer).toMatchObject({
          ok: false,
          code: "check_failed",
          frames: 5,
          startFrame: 0,
          endFrame: 5,
          broken: [{ firstFrame: 2, frames: 1 }],
          undeclared: [{ kind: "font", key: "Missing", firstFrame: 0, lastFrame: 4, frames: 4 }],
        })

        // Invalid scene and reversed range fail cleanly before checking frames.
        const unknown = yield* corte(folder, ["check", "Film.ts", "--scene", "Nowhere", "--json"])
        expect(unknown.code).not.toBe(0)
        expect(unknown.answer).toMatchObject({ ok: false, code: "frame_error", reason: "unknown_scene_error" })

        const reversed = yield* corte(folder, ["check", "Film.ts", "--range", "2s:1s", "--json"])
        expect(reversed.code).not.toBe(0)
        expect(reversed.answer).toMatchObject({ ok: false, code: "position_error", reason: "reversed_range_error" })
      }).pipe(Effect.scoped, Effect.provide(services)),
    120_000,
  )
})
