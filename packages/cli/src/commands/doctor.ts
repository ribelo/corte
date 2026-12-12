import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Stream from "effect/Stream"
import * as Command from "effect/cli/Command"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Movie from "@corte/core/Movie"
import * as Pixels from "@corte/core/Pixels"
import * as Generators from "../generate/generators.ts"
import { answer } from "../terminal/answer.ts"
import type * as Cards from "../terminal/cards/index.ts"
import * as Monitor from "../terminal/monitor.ts"
import { answering } from "../terminal/report.ts"
import { nativePlatform } from "@corte/core/internal/native"
import { packageName } from "@corte/core/internal/package-name"
import * as SpeechInstall from "@corte/core/internal/speech-install"

// What this machine can do with corte, in one look, before anyone pitches a film it can't make:
// each tool, what it's for, and the command that brings what's missing.

/** One thing corte can use: whether it's ready, what it is, what it's for, and how to get it. */
export interface Check {
  readonly id: string
  readonly ok: boolean
  readonly detail: string
  readonly for: string
  readonly next?: string
}

const check =
  (id: string, use: string, next: string | undefined) =>
  (ok: boolean, detail: string): Check => ({ id, ok, detail, for: use, ...(ok || next === undefined ? {} : { next }) })

/** The packages of `names` that don't resolve from corte, as the speech models import them. */
const unresolved = (names: ReadonlyArray<string>) =>
  Effect.forEach(names, (name) =>
    Effect.try(() => import.meta.resolve(name)).pipe(
      Effect.as([]),
      Effect.orElseSucceed(() => [name]),
    ),
  ).pipe(Effect.map((missing) => missing.flat()))

/** The first line a program prints about itself, or none when it isn't there. */
const versionOf = (command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const out = yield* spawner.string(ChildProcess.make(command, args, { stdin: "ignore", stderr: "ignore" }))
    return Option.fromNullishOr(
      out
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line !== ""),
    )
  }).pipe(Effect.orElseSucceed(() => Option.none<string>()))

const has = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.isSome),
    Effect.orElseSucceed(() => false),
  )

// FFmpeg can list an encoder that can't start on the machine. Write a short MP4 with the actual
// render settings to check the driver and encoder together. The size works with NVENC's minimums.
const noEncoders: ReadonlyArray<Movie.H264Encoder> = []
const usableEncoders = Effect.fnUntraced(function* (registered: ReadonlyArray<Movie.H264Encoder>) {
  if (registered.length === 0) return noEncoders
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "corte-doctor-" })
  const video = { width: 320, height: 180, fps: 30, durationInFrames: 1 }
  const rgba = new Uint8Array(video.width * video.height * 4)
  return yield* Effect.filter(registered, (encoder) =>
    Movie.write({ video, output: path.join(directory, `${encoder}.mp4`), encoder, frames: Stream.make(rgba) }).pipe(
      Effect.as(true),
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed(() => false),
    ),
  )
}, Effect.scoped)

/** Every check, run at once. */
export const checks = Effect.gen(function* () {
  const platform = yield* nativePlatform
  // How to install a tool, on this machine's operating system.
  const install = (how: { readonly mac: string; readonly linux: string; readonly windows: string }) =>
    platform.startsWith("darwin-") ? how.mac : platform.startsWith("win32-") ? how.windows : how.linux
  const addon = (script: string) =>
    `bun add ${packageName} with its optional dependencies (in corte's own checkout: bun run ${script})`
  const ffmpeg = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const ready = check(
      "ffmpeg",
      "rendering movies, reading video and sound",
      install({ mac: "brew install ffmpeg", linux: "apt install ffmpeg", windows: "winget install Gyan.FFmpeg" }),
    )
    const version = yield* versionOf("ffmpeg", ["-version"])
    if (Option.isNone(version)) return { check: ready(false, "not found"), mp4Encoders: noEncoders }
    const encoders = yield* spawner
      .string(ChildProcess.make("ffmpeg", ["-hide_banner", "-encoders"], { stdin: "ignore", stderr: "ignore" }))
      .pipe(Effect.orElseSucceed(() => ""))
    const names = new Set(encoders.split("\n").map((line) => line.trimStart().split(/\s+/, 3)[1]))
    const registered = Movie.H264Encoder.literals.filter((encoder) => names.has(encoder))
    const mp4Encoders = yield* usableEncoders(registered).pipe(Effect.orElseSucceed(() => noEncoders))
    const unavailable = registered.filter((encoder) => !mp4Encoders.includes(encoder))
    const number = version.value.replace(/^ffmpeg version /, "").split(" ")[0] ?? version.value
    const detail = [
      number,
      mp4Encoders.length > 0 ? `MP4 encoders: ${mp4Encoders.join(", ")}` : "no usable H.264 encoder for MP4",
      ...(mp4Encoders[0] !== undefined && !mp4Encoders.includes("libx264") ? [`use --encoder ${mp4Encoders[0]}`] : []),
      ...(unavailable.length === 0 ? [] : [`listed but failed to encode: ${unavailable.join(", ")}`]),
    ].join(" · ")
    return { check: ready(mp4Encoders.length > 0, detail), mp4Encoders }
  })
  const gpu = Effect.gen(function* () {
    const ready = check(
      "gpu",
      "3D (Space) and shaders",
      install({
        mac: addon("build:space"),
        linux: `a Vulkan driver (without a GPU: apt install mesa-vulkan-drivers), and ${addon("build:space")}`,
        windows: addon("build:space"),
      }),
    )
    return yield* (yield* Pixels.Gpu).stage.pipe(
      Effect.as(ready(true, `corte-space-${platform}`)),
      Effect.catch((error) => Effect.succeed(ready(false, error.message))),
    )
  })
  const skia = Effect.gen(function* () {
    const ready = check("skia", "drawing every frame: nothing renders without it", addon("build:skia"))
    return yield* Effect.tryPromise(() => import("@corte/skia")).pipe(
      Effect.flatMap((module) => Layer.build(module.layer)),
      Effect.as(ready(true, `corte-skia-${platform}`)),
      // Why it doesn't load: no build for this machine, or one installed that won't open.
      Effect.catch((error) => Effect.succeed(ready(false, error.message))),
      Effect.scoped,
    )
  })
  // A model on the machine speaks only in a project that has the packages it runs on.
  const runs = (id: string, use: string, title: string, packages: ReadonlyArray<string>) =>
    Effect.map(unresolved(packages), (missing) =>
      missing.length === 0
        ? check(id, use, undefined)(true, title)
        : check(
            id,
            use,
            `bun add ${missing.join(" ")}`,
          )(
            false,
            // Resolved from this corte: a film run by its project's own corte resolves from there.
            `${title}, but ${missing.join(" and ")} ${missing.length === 1 ? "doesn't" : "don't"} resolve where this corte runs: add ${missing.length === 1 ? "it" : "them"} to the film's project`,
          ),
    )
  const voices = Effect.forEach(SpeechInstall.models, (model) =>
    SpeechInstall.installed(model.name).pipe(
      Effect.orElseSucceed(() => false),
      Effect.flatMap((ok) =>
        ok
          ? runs(`voice:${model.name}`, "Speech.model", model.title, model.packages)
          : Effect.succeed(
              check(
                `voice:${model.name}`,
                "Speech.model",
                `corte install speech ${model.name}`,
              )(false, `not installed (${Math.round(model.size / 1e6)} MB)`),
            ),
      ),
    ),
  )
  const hearing = SpeechInstall.hearingInstalled.pipe(
    Effect.orElseSucceed(() => false),
    Effect.flatMap((ok) =>
      ok
        ? runs("hearing", "corte listen's words", SpeechInstall.hearing.title, SpeechInstall.hearing.packages)
        : Effect.succeed(check("hearing", "corte listen's words", "corte install hearing")(false, "not installed")),
    ),
  )
  const openai = has("OPENAI_API_KEY").pipe(
    Effect.map((ok) =>
      check(
        "generate:openai",
        "corte generate --with openai",
        "export OPENAI_API_KEY=…",
      )(ok, ok ? "OPENAI_API_KEY is set" : "no OPENAI_API_KEY"),
    ),
  )
  const gemini = has("GEMINI_API_KEY").pipe(
    Effect.map((ok) =>
      check(
        "generate:gemini",
        "corte generate --with gemini",
        "export GEMINI_API_KEY=…",
      )(ok, ok ? "GEMINI_API_KEY is set" : "no GEMINI_API_KEY"),
    ),
  )
  const chatgpt = Effect.gen(function* () {
    const codex = yield* versionOf("codex", ["--version"])
    if (Option.isNone(codex)) {
      return check(
        "generate:chatgpt",
        "corte generate --with chatgpt, on a ChatGPT plan",
        install({
          mac: "brew install --cask codex && codex login",
          linux: "npm install --global @openai/codex && codex login",
          windows: "npm install --global @openai/codex && codex login",
        }),
      )(false, "Codex isn't installed")
    }
    const signedIn = yield* Generators.codexSignedIn("codex")
    return check(
      "generate:chatgpt",
      "corte generate --with chatgpt, on a ChatGPT plan",
      "codex login",
    )(signedIn, signedIn ? `${codex.value}, signed in to ChatGPT` : `${codex.value}, not signed in to ChatGPT`)
  })
  const blender = versionOf("blender", ["--version"]).pipe(
    Effect.map((version) =>
      check(
        "blender",
        "making and converting 3D models",
        install({
          mac: "brew install --cask blender",
          linux: "install Blender from blender.org",
          windows: "winget install BlenderFoundation.Blender",
        }),
      )(
        Option.isSome(version),
        Option.getOrElse(version, () => "not found"),
      ),
    ),
  )
  const uv = versionOf("uv", ["--version"]).pipe(
    Effect.map((version) =>
      check(
        "uv",
        "outside tools the skill suggests, such as cutting out a subject or splitting a song's stems",
        install({
          mac: "brew install uv",
          linux: "curl -LsSf https://astral.sh/uv/install.sh | sh",
          windows: 'powershell -c "irm https://astral.sh/uv/install.ps1 | iex"',
        }),
      )(
        Option.isSome(version),
        Option.getOrElse(version, () => "not found"),
      ),
    ),
  )
  const readers = Effect.forEach(SpeechInstall.readers, (reader) => {
    const use = `corte find --text${reader.recommended ? ", recommended" : ""}`
    return SpeechInstall.readerInstalled(reader.name).pipe(
      Effect.orElseSucceed(() => false),
      Effect.flatMap((ok) =>
        ok
          ? runs(`reading:${reader.name}`, use, reader.title, reader.packages)
          : Effect.succeed(
              check(
                `reading:${reader.name}`,
                use,
                `corte install reading ${reader.name}`,
              )(false, `not installed (${Math.round(reader.size / 1e6)} MB)`),
            ),
      ),
    )
  })
  const [ffmpegFound, ...others] = yield* Effect.all(
    [ffmpeg, gpu, skia, voices, hearing, readers, openai, gemini, chatgpt, blender, uv],
    { concurrency: "unbounded" },
  )
  const list: ReadonlyArray<Check> = [ffmpegFound.check, ...others.flat()]
  return { platform, checks: list, mp4Encoders: ffmpegFound.mp4Encoders }
})

export const doctor = Command.make(
  "doctor",
  {},
  Effect.fn("CLI.doctor")(function* () {
    const { platform, checks: list, mp4Encoders } = yield* Monitor.spinning("looking at this machine", checks)
    const generators = list
      .filter((item) => item.ok && item.id.startsWith("generate:"))
      .map((item) => item.id.slice("generate:".length))
    const ready = (id: string) => list.some((item) => item.id === id && item.ok)
    // What a film can use here, at a glance.
    const can = {
      // Every frame is drawn with Skia; a movie is encoded with FFmpeg.
      draw: ready("skia"),
      render: ready("skia") && ready("ffmpeg"),
      mp4Encoders,
      threeD: ready("gpu"),
      generate: generators,
      voices: list
        .filter((item) => item.ok && item.id.startsWith("voice:"))
        .map((item) => item.id.slice("voice:".length)),
      hear: ready("hearing"),
      read: list
        .filter((item) => item.ok && item.id.startsWith("reading:"))
        .map((item) => item.id.slice("reading:".length)),
      blender: ready("blender"),
    }
    const width = Math.max(...list.map((item) => item.id.length))
    const summary =
      generators.length === 0
        ? "No image generator is ready: the pictures you bring still work."
        : `corte generate --with auto uses ${generators[0]}.`
    yield* answer(
      { platform, can, generators, checks: list },
      [
        `corte doctor · ${platform}`,
        ...list.map(
          (item) =>
            `${item.ok ? "✓" : "✗"} ${item.id.padEnd(width)}  ${item.detail} · ${item.for}${item.next === undefined ? "" : `\n  ${" ".repeat(width)}  → ${item.next}`}`,
        ),
        summary,
      ],
      Effect.succeed<Cards.Shown>({ _tag: "Doctor", platform, checks: list, summary }),
    )
  }, answering),
).pipe(
  Command.withDescription(
    "Say what this machine can do with corte: Skia, FFmpeg, the GPU, voices, image generators, Blender, uv, and how to get what's missing",
  ),
  Command.withExamples([
    { command: "corte doctor", description: "A list a person reads" },
    {
      command: "corte doctor --json",
      description: "The same for an agent: { platform, can, generators, checks: [{ id, ok, detail, for, next? }] }",
    },
  ]),
)
