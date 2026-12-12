import * as Console from "effect/Console"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as CliError from "effect/cli/CliError"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Composition from "@corte/core/Composition"
import * as Layout from "@corte/core/internal/layout"
import * as MovieInternal from "@corte/core/internal/movie"
import * as Rate from "@corte/core/internal/rate"
import * as Reuse from "@corte/core/internal/reuse"
import * as Movie from "@corte/core/Movie"
import * as Rasterizer from "@corte/core/Rasterizer"
import { answer, near, written } from "../terminal/answer.ts"
import type * as Cards from "../terminal/cards/index.ts"
import { again, answering, flagValue, say } from "../terminal/report.ts"
import type * as Shown from "../terminal/shown.ts"
import * as Monitor from "../terminal/monitor.ts"
import * as Contents from "../reading/contents.ts"
import * as Bitrate from "../reading/bitrate.ts"
import * as Findings from "../reading/findings.ts"
import * as Position from "../reading/position.ts"
import * as CliMeasure from "../measure.ts"
import * as Screen from "../terminal/screen.ts"
import { loudness, namedScene, range, sourceArgs } from "../flags.ts"
import { prepare, rasterizer } from "../film.ts"
import * as SourceThreads from "../sources/threads.ts"
import * as Segments from "../segments.ts"

const moviePath = Flag.File("output").pipe(
  Flag.withSchema(Schema.String.check(Schema.isPattern(/\.(mp4|mov|webm|gif|wav)$/i))),
  Flag.withDescription(
    "Path for the movie: .mp4 (H.264), .mov (ProRes 4444, keeps alpha), .webm (VP9, keeps alpha) or .gif; or .wav for its sound alone, mixed as the movie would carry it, no frame drawn",
  ),
)

// A path for the sound alone: a WAV.
const soundOnly = (output: string) => /\.wav$/i.test(output)

/** A WAV asked for with nothing to put in it. */
export class NoSoundToWriteError extends Schema.TaggedError<NoSoundToWriteError>("corte/cli/NoSoundToWriteError")(
  "NoSoundToWriteError",
  { output: Schema.String, silent: Schema.Boolean },
) {
  override get message(): string {
    return this.silent
      ? `${this.output} is the sound alone, which --silent leaves out: drop --silent, or write a movie`
      : `The film plays no sound there, so there's nothing to write to ${this.output}: render a movie instead`
  }
}
const concurrency = Flag.Int("concurrency").pipe(
  Flag.withSchema(Movie.Concurrency),
  Flag.withDescription("Frames built and rasterized at once (default: one per core); they still reach FFmpeg in order"),
  Flag.optional,
)
const silent = Flag.Boolean("silent").pipe(Flag.withDescription("Leave the sound out"), Flag.withDefault(false))
const processes = Flag.Int("processes").pipe(
  Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }))),
  Flag.withDescription(
    "Render in this many processes, each its share of the frames, then join them without encoding again: " +
      "for frames built in TypeScript, such as sources of pixels, which one process builds one at a time",
  ),
  Flag.withDefault(1),
)

const incremental = Flag.Boolean("incremental").pipe(
  Flag.withDescription(
    "For a revision of a film rendered before: join the stretches of movie earlier --incremental renders encoded " +
      "whose frames are the same, read back the frames they drew the same, and draw and encode only the rest. " +
      "A frame is the same when its Scene IR, images, fonts, size and renderer are, and its sources of pixels " +
      "and videos give what they gave. The sound is mixed again every time",
  ),
  Flag.withDefault(false),
)

const videoEncoder = Flag.Literals("encoder", Movie.H264Encoder.literals).pipe(
  Flag.withDescription("H.264 encoder for MP4 output: libx264 (default), h264_nvenc, or h264_videotoolbox"),
  Flag.optional,
)

const seconds = (milliseconds: number) => `${(milliseconds / 1000).toFixed(3)}s`
const rounded = (value: number, places: number) => Number(value.toFixed(places))

/** Parts that took a measurable time: under a tenth of a millisecond a frame, nothing to say. */
const measurable = (parts: ReadonlyArray<CliMeasure.Part>, divisor = 1) =>
  parts.filter((part) => part.ms / divisor >= 0.1)

/** A part of the work as `--json` gives it: its kind, which, and its time in `key`'s unit. */
const partJson = (part: CliMeasure.Part, key: "ms" | "seconds" | "msPerFrame", divisor = 1) => ({
  kind: part.kind,
  ...(part.name === undefined ? {} : { name: part.name }),
  [key]: rounded(part.ms / divisor, key === "seconds" ? 3 : 1),
})

/** Parts as a line reads them: `source mandelbrot 2.01s · raster 40ms`, the longest first. */
const partsLine = (parts: ReadonlyArray<CliMeasure.Part>, divisor = 1, most = 4) =>
  measurable(parts, divisor)
    .slice(0, most)
    .map((part) => `${part.kind}${part.name === undefined ? "" : ` ${part.name}`} ${Screen.perFrame(part.ms, divisor)}`)
    .join(" · ")

/** What a frame draws, as a line reads it: `812 nodes, 3 blurs (widest 40), source mandelbrot`. */
const contentsLine = (contents: Contents.Contents) =>
  [
    `${contents.nodes} nodes`,
    ...(contents.blurs === undefined ? [] : [`${contents.blurs} blurs (widest ${contents.widestBlur ?? 0})`]),
    ...(contents.shadows === undefined ? [] : [`${contents.shadows} shadows`]),
    ...(contents.masks === undefined ? [] : [`${contents.masks} masks`]),
    ...(contents.layers === undefined ? [] : [`${contents.layers} layers`]),
    ...(contents.videos === undefined ? [] : [`${contents.videos} videos`]),
    ...(contents.sources ?? []).map((source) => `source ${source.name}`),
  ].join(", ")

/**
 * Where a render's time went, as `--json` gives it and as lines: what preparing was made of; each
 * scene's frames in the order they play, how fast they came, what one cost and what drawing it was
 * made of; and the frames that cost the most, with what they draw, for `corte frame --at` to look at.
 */
const spentOf = (
  { shots, slowest, parts }: Screen.Breakdown,
  prepared: ReadonlyArray<CliMeasure.Part>,
  drawn: ReadonlyMap<number, Contents.Contents>,
  found: ReadonlyArray<Findings.Finding>,
  weights: ReadonlyArray<Bitrate.Weight> | undefined,
) => {
  // Each shot with what its frames weigh in the file, when the file could be read back.
  const weighed = shots.map((shot, index) => {
    const weight = weights?.[index]
    return weight === undefined ? shot : { ...shot, kbps: weight.kbps, bytes: weight.bytes }
  })
  const scenes = weighed
    .filter((shot) => shot.frames > 0)
    .map((shot) => ({
      name: shot.name,
      startFrame: shot.startFrame,
      frames: shot.frames,
      seconds: rounded(shot.waitMs / 1000, 3),
      fps: rounded(shot.waitMs > 0 ? (shot.frames / shot.waitMs) * 1000 : 0, 2),
      sceneSeconds: rounded(shot.sceneMs / 1000, 3),
      rasterSeconds: rounded(shot.rasterMs / 1000, 3),
      sceneMsPerFrame: rounded(shot.sceneMs / shot.frames, 1),
      rasterMsPerFrame: rounded(shot.rasterMs / shot.frames, 1),
      cpuSeconds: rounded(shot.cpuMs / 1000, 3),
      coresBusy: rounded(shot.waitMs > 0 ? shot.cpuMs / shot.waitMs : 0, 2),
      rssMiB: Math.round(shot.rssMiB),
      parts: measurable(shot.parts, shot.frames).map((part) => partJson(part, "msPerFrame", shot.frames)),
      ...("kbps" in shot ? { bitrateKbps: Math.round(shot.kbps), bytes: shot.bytes } : {}),
    }))
  const slowestFrames = slowest.map((frame) => {
    const contents = drawn.get(frame.frame)
    return {
      frame: frame.frame,
      ...(frame.shot === undefined ? {} : { scene: frame.shot }),
      sceneMs: rounded(frame.sceneMs, 1),
      rasterMs: rounded(frame.rasterMs, 1),
      parts: measurable(frame.parts).map((part) => partJson(part, "ms")),
      ...(contents === undefined ? {} : { contents }),
    }
  })

  const width = Math.max(0, ...scenes.map((scene) => scene.name.length))
  const lines = [
    ...(prepared.length === 0 ? [] : [`Preparing: ${partsLine(prepared, 1, 6)}`]),
    ...shots
      .filter((shot) => shot.frames > 0)
      .map((shot, index) => {
        const scene = scenes[index]
        if (scene === undefined) return ""
        const made = partsLine(shot.parts, shot.frames, 3)
        return `${scene.name.padEnd(width)}  ${scene.frames} frames · ${scene.fps} fps · scene ${scene.sceneMsPerFrame}ms + raster ${scene.rasterMsPerFrame}ms a frame${made === "" ? "" : ` (${made})`} · ${scene.coresBusy} cores busy · ${scene.rssMiB} MiB${scene.bitrateKbps === undefined ? "" : ` · ${Screen.bitrate(scene.bitrateKbps)}`}`
      }),
    ...found.map((finding) => `▲ ${finding.message}${finding.next === undefined ? "" : `\n  → ${finding.next}`}`),
    ...slowest.map((frame, index) => {
      const contents = drawn.get(frame.frame)
      const made = partsLine(frame.parts, 1, 3)
      return `${index === 0 ? "Slowest frames: " : "                "}${frame.frame}${frame.shot === undefined ? "" : ` (${frame.shot})`} scene ${rounded(frame.sceneMs, 1)}ms + raster ${rounded(frame.rasterMs, 1)}ms${made === "" ? "" : ` (${made})`}${contents === undefined ? "" : ` · ${contentsLine(contents)}`}`
    }),
  ]
  return {
    json: {
      prepareParts: measurable(prepared).map((part) => partJson(part, "seconds", 1000)),
      parts: measurable(parts).map((part) => partJson(part, "seconds", 1000)),
      scenes,
      slowestFrames,
      findings: found,
    },
    lines,
    card: { spent: weighed, slowest, parts, prepareParts: prepared, findings: found },
  }
}

/** What each shot weighs in the written file, read back from it; nothing when it can't be. */
const weightsOf = (output: string, render: Screen.Render) =>
  Bitrate.frameBytes(output).pipe(
    Effect.map((bytes) =>
      bytes === undefined ? undefined : Bitrate.perShot(bytes, render.shots, render.count, render.fps),
    ),
  )

// A frame that takes longer than this a run isn't measured alone: three runs would add too much.
const tooLongToMeasure = 10_000

/**
 * The slowest shot's slowest frame, measured alone once the render is done: what it's made of
 * without the wait frames in flight put on each other. Nothing when it would take too long, or when
 * it fails: the render said what it could.
 */
const aloneOf = <E>(prepared: Composition.Prepared<E>, breakdown: Screen.Breakdown) =>
  Effect.gen(function* () {
    const chosen = Findings.frameToMeasure(breakdown)
    if (chosen === undefined || chosen.ms > tooLongToMeasure) return undefined
    const canvas = yield* (yield* Rasterizer.Rasterizer).prepare(prepared.assets)
    const took = yield* CliMeasure.frameAlone(prepared, canvas, Composition.FrameIndex.make(chosen.frame))
    return { frame: chosen.frame, shot: chosen.shot.name, took }
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => undefined),
  )

// The flags a render and `corte frame` share that make one film drawn one way.
const sharedWithFrame = ["--input", "--nest"] as const

/**
 * What a command needs to look again at the film a render drew: the render again, as typed, in the
 * processes suggested for this machine, and `corte frame` for the same film.
 */
const commandsOf = Effect.fnUntraced(function* (composition: string, cores: number) {
  // The flags `corte frame` shares with the render that make it the same film drawn the same way;
  // not `--scene`, since the frame told is counted in the whole film.
  const shared: Array<string> = []
  for (const flag of sharedWithFrame) {
    const value = yield* flagValue(flag)
    if (value !== undefined) shared.push(flag, value)
  }
  return {
    again: yield* again({ "--processes": String(Findings.processesFor(cores)) }),
    frame: ["corte", "frame", yield* near(composition), ...shared],
  }
})

/** The frame measured alone, as `--json` gives it. */
const aloneJson = (alone: Findings.Facts["alone"]) =>
  alone === undefined
    ? {}
    : {
        slowestFrameAlone: {
          frame: alone.frame,
          scene: alone.shot,
          sceneMs: rounded(alone.took.sceneMs, 1),
          rasterMs: rounded(alone.took.rasterMs, 1),
          parts: measurable(alone.took.parts).map((part) => partJson(part, "ms")),
          runs: alone.took.runs,
        },
      }

/** What the slowest frames draw, built again: a frame that fails to build again is left out. */
const contentsOf = <E>(prepared: Composition.Prepared<E>, breakdown: Screen.Breakdown) => {
  const sizes = Layout.sizesOf(prepared.assets)
  return Effect.forEach(breakdown.slowest, ({ frame }) =>
    prepared.sceneAt(Composition.FrameIndex.make(frame)).pipe(
      Effect.map((scene) => [
        [frame, Contents.contents(Layout.lay(scene, prepared.assets.fonts, sizes).frame)] as const,
      ]),
      Effect.orElseSucceed(() => []),
    ),
  ).pipe(Effect.map((each) => new Map(each.flat())))
}

const peakRssMiB = Effect.sync(() => process.resourceUsage().maxRSS / 1024)
/** The machine's cores, for how many of them a render kept busy. */
const coresHere = Effect.sync(() => Math.max(1, globalThis.navigator?.hardwareConcurrency ?? 1))

/**
 * A render split among `processes` children of this command, each its share of the frames, without
 * sound: then the parts joined in order, with the soundtrack mixed once and laid under them. Each
 * process builds its frames on a thread of its own, which is what frames built in TypeScript need.
 */
const inProcesses = Effect.fnUntraced(function* ({
  composition,
  input,
  output,
  nest,
  scene,
  span,
  silent,
  loudness,
  processes,
  concurrency,
  incremental,
  videoEncoder,
  prepared,
  count,
  offset,
  prepareMs,
  cpuBefore,
  prepareParts,
}: {
  readonly composition: string
  readonly input: Option.Option<unknown>
  readonly output: string
  readonly nest: string | undefined
  readonly scene: string | undefined
  readonly span: Movie.Span | undefined
  readonly silent: boolean
  readonly loudness: number | undefined
  readonly processes: number
  readonly concurrency: number | undefined
  readonly incremental: boolean
  readonly videoEncoder: Movie.H264Encoder | undefined
  readonly prepared: Composition.Prepared<unknown>
  readonly count: number
  readonly offset: number
  readonly prepareMs: number
  /** The CPU the process had used before preparing: loading corte isn't the render's. */
  readonly cpuBefore: number
  readonly prepareParts: ReadonlyArray<CliMeasure.Part>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const started = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "corte-render-" })
  const extension = path.extname(output)
  const sound = path.join(directory, "soundtrack.wav")
  const inputFile = Option.isSome(input) ? path.join(directory, "input.json") : undefined
  if (Option.isSome(input) && inputFile !== undefined) yield* fs.writeFileString(inputFile, JSON.stringify(input.value))
  // A part is told its frames as `--range` reads them: from the scene's start when it's given
  // `--scene`, from the film's otherwise; `offset` is where they are in the film.
  const asked = span?.startFrame ?? 0
  const shares = Math.min(processes, count)
  const parts = Array.from({ length: shares }, (_, index) => {
    const from = Math.floor((count * index) / shares)
    const to = Math.floor((count * (index + 1)) / shares)
    return { index, from, to, file: path.join(directory, `part-${String(index).padStart(3, "0")}${extension}`) }
  })
  const cores = yield* MovieInternal.defaultConcurrency
  const each = concurrency ?? Math.max(1, Math.round(cores / shares))
  const [runtime, script] = yield* Effect.sync(() => [process.execPath, process.argv[1] ?? ""] as const)
  const plan = yield* planOf({
    composition,
    prepared,
    scene,
    offset,
    count,
    how: `${shares} processes × ${each}`,
    shares: parts,
  })
  // What reusing frames did in each part, added up as they tell it.
  const reused = yield* Ref.make(Reuse.empty)
  const { render } = yield* Monitor.watch(
    plan,
    Effect.fnUntraced(function* (monitor) {
      if (monitor.mode === "lines") {
        yield* Console.error(
          `Rendering ${scene === undefined ? "" : `${scene} · `}${count} frames in ${shares} processes · ${each} at once each`,
        )
      }
      // The sound first, mixed once for every part, then laid under them when they're joined.
      yield* monitor.phase("mixing the sound")
      const mixed = silent
        ? false
        : yield* Movie.soundtrack(prepared, {
            output: sound,
            ...(scene === undefined ? {} : { scene }),
            ...(span === undefined ? {} : { span }),
            loudness,
          })
      yield* monitor.phase(undefined)
      yield* Effect.forEach(
        parts,
        Effect.fnUntraced(function* ({ index, from, to, file }) {
          const label = `[${index + 1}/${shares}]`
          const child = yield* spawner.spawn(
            ChildProcess.make(
              runtime,
              [
                script,
                "render",
                composition,
                "--output",
                file,
                "--silent",
                "--range",
                `${asked + from}:${asked + to}`,
                "--concurrency",
                String(each),
                ...(nest === undefined ? [] : ["--nest", nest]),
                ...(scene === undefined ? [] : ["--scene", scene]),
                ...(inputFile === undefined ? [] : ["--input", inputFile]),
                ...(incremental ? ["--incremental"] : []),
                ...(videoEncoder === undefined ? [] : ["--encoder", videoEncoder]),
              ],
              { stdout: "ignore", env: { [Monitor.partVariable]: "1" }, extendEnv: true },
            ),
          )
          // The part's frames, as it reports them; anything else it says, passed on.
          const tail: Array<string> = []
          yield* child.stderr.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach((line) => {
              const read = Monitor.readPart(line)
              if (read._tag === "Frame") {
                return monitor.drawn({
                  lane: index,
                  index: from + read.index,
                  color: read.color < 0 ? undefined : read.color,
                  sceneMs: read.sceneMs,
                  rasterMs: read.rasterMs,
                  waitMs: read.waitMs,
                  cpuMs: read.cpuMs,
                  rssMiB: read.rssMiB,
                  parts: read.parts,
                })
              }
              if (read._tag === "Picture") return monitor.picture(index, read.picture)
              if (read._tag === "Reused") return Ref.update(reused, (sum) => Reuse.add(sum, read.stats))
              tail.push(read.line)
              if (tail.length > 12) tail.shift()
              return Console.error(`${label} ${read.line}`)
            }),
          )
          const code = yield* child.exitCode
          if (code !== 0) {
            return yield* new CliError.UserError({
              userMessage: `Part ${index + 1} of ${shares}, frames ${offset + from} to ${offset + to}, failed:\n${tail.join("\n")}`,
              cause: code,
            })
          }
        }, Effect.scoped),
        { concurrency: shares, discard: true },
      )
      const [first, ...rest] = parts.map(({ file }) => file)
      if (first === undefined) return yield* new CliError.UserError({ userMessage: "Nothing to render", cause: count })
      yield* monitor.phase(`joining ${shares} parts${mixed === true ? " over the sound" : ""}`)
      yield* Movie.join([first, ...rest], { output, soundtrack: mixed === true ? sound : undefined })
    }),
  )
  const finished = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
  const milliseconds = finished - started + prepareMs
  // This process's CPU and memory and its parts', taken with the render's end: what's done after to
  // report on it, such as drawing a frame again, isn't the render's. The memory is the most each
  // held, added up as if they peaked at once.
  const cpuMs =
    (yield* Monitor.cpuTime) - cpuBefore + render.spent.cpuMs.reduce((sum, each) => sum + Math.max(0, each), 0)
  const partsMiB = render.lanes.reduce((sum, lane) => {
    let most = 0
    for (let index = lane.from; index < lane.to; index++) most = Math.max(most, render.spent.rssMiB[index] ?? 0)
    return sum + most
  }, 0)
  const memory = (yield* peakRssMiB) + partsMiB
  const breakdown = Screen.breakdown(render)
  const alone = yield* aloneOf(prepared, breakdown)
  const found = Findings.findings({
    ...(yield* commandsOf(composition, yield* coresHere)),
    processes: shares,
    splits: true,
    cores: yield* coresHere,
    milliseconds,
    prepareMs,
    prepareParts,
    breakdown,
    render,
    alone,
  })
  const spent = spentOf(
    breakdown,
    prepareParts,
    yield* contentsOf(prepared, breakdown),
    found,
    yield* weightsOf(output, render),
  )
  const cpu = { ms: cpuMs, cores: yield* coresHere }
  // The parts kept what they drew; the cache is pruned once, after all of them.
  const reusing = incremental ? reusedOf(yield* Ref.get(reused), yield* Reuse.prune(), count, undefined) : undefined
  yield* answer(
    {
      output,
      seconds: milliseconds / 1000,
      prepareSeconds: prepareMs / 1000,
      sceneSeconds: render.sceneMs / 1000,
      rasterSeconds: render.rasterMs / 1000,
      ...cpuJson(cpu, milliseconds),
      peakRssMiB: memory,
      processes: shares,
      ...(reusing === undefined ? {} : { incremental: reusing.json }),
      ...spent.json,
      ...aloneJson(alone),
    },
    [
      `Wrote ${output} · ${seconds(finished - started)} in ${shares} processes`,
      `Prepare ${seconds(prepareMs)} · scene ${seconds(render.sceneMs)} · raster ${seconds(render.rasterMs)}`,
      ...(reusing === undefined ? [] : [reusing.line]),
      cpuLine(cpu, milliseconds),
      `Peak RSS, the parts' added: ${memory.toFixed(1)} MiB`,
      ...spent.lines,
    ],
    renderedOf(render, spent.card, {
      output,
      milliseconds,
      prepareMs,
      sceneMs: render.sceneMs,
      rasterMs: render.rasterMs,
      ffmpeg: undefined,
      processes: shares,
      memory,
      cpu,
    }),
  )
})

/** The CPU a render used, every thread's of its processes, and how many of the cores that kept busy. */
const cpuJson = (cpu: { readonly ms: number; readonly cores: number }, milliseconds: number) => ({
  cpuSeconds: rounded(cpu.ms / 1000, 3),
  cores: cpu.cores,
  coresBusy: rounded(cpu.ms / Math.max(1, milliseconds), 2),
})

const cpuLine = (cpu: { readonly ms: number; readonly cores: number }, milliseconds: number) => {
  const { cpuSeconds, coresBusy } = cpuJson(cpu, milliseconds)
  return `Bun CPU ${cpuSeconds}s · ${coresBusy} of ${cpu.cores} cores busy`
}

/** Frames' or segments' entries after a render, as `--json` gives them. */
const keptJson = (kept: Reuse.Kept) => ({
  directory: kept.directory,
  entries: kept.entries,
  MiB: rounded(kept.bytes / 1024 ** 2, 1),
  limitMiB: rounded(kept.limit / 1024 ** 2, 1),
  evicted: kept.evicted,
})

/**
 * What reusing frames did, as `--json` gives it and as a line: the segments joined as they were kept,
 * the frames looked up, and what the cache keeps.
 */
const reusedOf = (
  stats: Reuse.Stats,
  kept: { readonly frames: Reuse.Kept; readonly segments: Reuse.Kept } | undefined,
  count: number,
  segmented: Segments.Segmented | undefined,
) => {
  const framesReused = segmented?.framesReused ?? 0
  const json = {
    frames: count,
    hits: stats.hits,
    misses: stats.misses,
    changed: stats.changed,
    rejected: stats.rejected,
    unkept: stats.unkept,
    rasterizationsAvoided: stats.hits + framesReused,
    stored: stats.stored,
    ...(stats.unstored === 0 ? {} : { unstored: stats.unstored }),
    ...(segmented === undefined
      ? {}
      : {
          segments: {
            count: segmented.segments,
            reused: segmented.reused,
            framesReused,
            encoded: segmented.segments - segmented.reused,
            changed: stats.segments.changed,
            rejected: stats.segments.rejected,
            stored: stats.segments.stored,
            unkept: stats.segments.unkept,
            ...(stats.segments.unstored === 0 ? {} : { unstored: stats.segments.unstored }),
          },
          planSeconds: rounded(segmented.planMs / 1000, 3),
        }),
    keySeconds: rounded(stats.keyMs / 1000, 3),
    readSeconds: rounded(stats.readMs / 1000, 3),
    verifySeconds: rounded(stats.verifyMs / 1000, 3),
    storeSeconds: rounded(stats.storeMs / 1000, 3),
    ...(kept === undefined ? {} : { cache: { frames: keptJson(kept.frames), segments: keptJson(kept.segments) } }),
  }
  const mib = (bytes: number) => rounded(bytes / 1024 ** 2, 1)
  const line = [
    `Reused ${stats.hits + framesReused} of ${count} frames`,
    ...(segmented === undefined
      ? []
      : [`${segmented.reused} of ${segmented.segments} segments joined as kept, ${framesReused} frames`]),
    `read ${stats.hits} · drew ${stats.misses}`,
    ...(stats.changed + stats.segments.changed === 0
      ? []
      : [`${stats.changed + stats.segments.changed} whose sources or videos drew otherwise`]),
    ...(stats.unkept === 0 ? [] : [`${stats.unkept} not kept, their sources drawing from inputs`]),
    ...(stats.rejected + stats.segments.rejected === 0
      ? []
      : [`${stats.rejected + stats.segments.rejected} unreadable entries made again`]),
    ...(kept === undefined
      ? []
      : [
          `cache ${mib(kept.frames.bytes + kept.segments.bytes)} MiB of ${mib(kept.frames.limit + kept.segments.limit)} MiB`,
        ]),
  ].join(" · ")
  return { json, line }
}

/** What the monitor needs to know of a render before it starts. */
const planOf = Effect.fnUntraced(function* ({
  composition,
  prepared,
  scene,
  offset,
  count,
  how,
  shares,
}: {
  readonly composition: string
  readonly prepared: Composition.Prepared<unknown>
  readonly scene: string | undefined
  readonly offset: number
  readonly count: number
  readonly how: string
  readonly shares: ReadonlyArray<{ readonly from: number; readonly to: number }>
}) {
  const path = yield* Path.Path
  const near = path.relative(path.resolve("."), composition)
  const plan: Monitor.Plan = {
    file: near.startsWith("..") ? composition : near,
    scene,
    width: prepared.video.width,
    height: prepared.video.height,
    fps: prepared.video.fps,
    how,
    offset,
    count,
    shots: prepared.scenes
      .map((shot) => ({
        name: shot.name,
        from: Math.max(0, shot.startFrame - offset),
        to: Math.min(count, shot.startFrame + shot.durationInFrames - offset),
      }))
      .filter((shot) => shot.to > shot.from),
    shares: shares.map(({ from, to }) => ({ from, to })),
  }
  return plan
})

/** The card a render leaves on a terminal: its barcode, the file, and where the time went. */
const renderedOf = Effect.fnUntraced(function* (
  render: Screen.Render,
  spent: Pick<Shown.Rendered, "spent" | "slowest" | "parts" | "prepareParts" | "findings">,
  facts: {
    readonly output: string
    readonly milliseconds: number
    readonly prepareMs: number
    readonly sceneMs: number
    readonly rasterMs: number
    readonly ffmpeg: { readonly cpuSeconds: number; readonly wallSeconds: number } | undefined
    readonly processes: number
    readonly memory: number | undefined
    readonly cpu: Shown.Rendered["cpu"]
  },
) {
  const card: Cards.Shown = {
    _tag: "Rendered",
    count: render.count,
    fps: render.fps,
    width: render.width,
    height: render.height,
    shots: render.shots,
    colors: Array.from(render.colors),
    written: yield* written(facts.output),
    milliseconds: facts.milliseconds,
    prepareMs: facts.prepareMs,
    sceneMs: facts.sceneMs,
    rasterMs: facts.rasterMs,
    ...(facts.ffmpeg === undefined ? {} : { ffmpeg: facts.ffmpeg }),
    processes: facts.processes,
    ...(facts.memory === undefined ? {} : { memory: facts.memory }),
    ...(facts.cpu === undefined ? {} : { cpu: facts.cpu }),
    ...spent,
  }
  return card
})

export const render = Command.make(
  "render",
  {
    ...sourceArgs,
    scene: namedScene,
    range,
    output: moviePath,
    concurrency,
    silent,
    loudness,
    processes,
    incremental,
    videoEncoder,
  },
  Effect.fn("CLI.render")(
    function* ({
      composition,
      input,
      nest,
      output,
      scene,
      range,
      concurrency,
      silent,
      loudness,
      processes,
      incremental,
      videoEncoder: requestedEncoder,
    }) {
      const videoEncoder = Option.getOrUndefined(requestedEncoder)
      if (videoEncoder !== undefined && MovieInternal.formatOf(output) !== "mp4") {
        return yield* new Movie.EncoderError({
          reason: new Movie.EncoderRequiresMp4Error({ output, encoder: videoEncoder }),
        })
      }
      // The CPU loading corte took, which the render's isn't.
      const cpuBefore = yield* Monitor.cpuTime
      // What preparing and each frame are made of, from the spans corte opens round them.
      const measured = yield* CliMeasure.make
      const [prepTime, { prepared, selected, span }] = yield* Effect.timed(
        Monitor.spinning(
          `preparing ${composition}`,
          Effect.gen(function* () {
            const prepared = yield* prepare(composition, input, nest)
            const span = Option.isSome(range) ? yield* Position.toSpan(range.value, prepared.video.fps) : undefined
            const selected = yield* MovieInternal.select(prepared, { scene: Option.getOrUndefined(scene), span })
            return { prepared, selected, span }
          }),
        ).pipe(Effect.withTracer(measured.tracer)),
      )
      const { width, height, fps, durationInFrames } = prepared.video
      const count = selected?.durationInFrames ?? durationInFrames
      const offset = selected?.startFrame ?? 0
      const named = Option.getOrUndefined(scene)
      const prepMs = Duration.toMillis(prepTime)
      // The sound alone: mixed as the movie would carry it, its frames never drawn.
      if (soundOnly(output)) {
        if (silent) return yield* new NoSoundToWriteError({ output, silent })
        const [mixTime, wrote] = yield* Effect.timed(
          Movie.soundtrack(prepared, {
            output,
            ...(named === undefined ? {} : { scene: named }),
            ...(span === undefined ? {} : { span }),
            loudness: Option.getOrUndefined(loudness),
          }),
        )
        if (!wrote) return yield* new NoSoundToWriteError({ output, silent })
        const milliseconds = prepMs + Duration.toMillis(mixTime)
        return yield* say({ output, seconds: rounded(count / fps, 3), milliseconds: Math.round(milliseconds) }, [
          `Wrote ${output} · the sound alone · ${seconds(milliseconds)} total`,
        ])
      }
      if (processes > 1 && !output.toLowerCase().endsWith(".gif")) {
        return yield* inProcesses({
          composition,
          input,
          output,
          nest: Option.getOrUndefined(nest),
          scene: named,
          span,
          silent,
          loudness: Option.getOrUndefined(loudness),
          processes,
          concurrency: Option.getOrUndefined(concurrency),
          incremental,
          videoEncoder,
          prepared,
          count,
          offset,
          prepareMs: prepMs,
          cpuBefore,
          prepareParts: measured.prepared(),
        })
      }
      const parallel = Option.getOrUndefined(concurrency) ?? (yield* MovieInternal.defaultConcurrency)
      const rasterizing = yield* Rasterizer.Rasterizer
      // With --incremental, frames are drawn through the cache: those it has are read, the rest drawn and kept.
      const cache = incremental ? Option.some(yield* Reuse.make()) : Option.none<Reuse.Reuse>()
      const plan = yield* planOf({
        composition,
        prepared,
        scene: named,
        offset,
        count,
        how: `${parallel} at once`,
        shares: [{ from: 0, to: count }],
      })
      const selection = { scene: named, span }
      const transparent = MovieInternal.transparent(MovieInternal.formatOf(output) ?? "mp4")
      const drawing = Option.match(cache, { onNone: () => rasterizing, onSome: ({ through }) => through(rasterizing) })
      // Movie.render, with the monitor watching each frame on its way to FFmpeg.
      const {
        result: [wallTime, { encoder, segmented }],
        render,
      } = yield* Monitor.watch(plan, (monitor) =>
        Effect.gen(function* () {
          if (monitor.mode === "lines") {
            yield* Console.error(
              `Rendering ${named === undefined ? "" : `${named} · `}${count} frames · ${width}×${height} at ${Rate.format(fps)} · ${parallel} at once`,
            )
          }
          // Reusing, a movie that can be joined from pieces is rendered in segments, kept encoded;
          // a part of a render in processes leaves that to the render that joins the parts.
          if (Option.isSome(cache) && MovieInternal.formatOf(output) !== "gif" && monitor.mode !== "part") {
            return yield* Effect.timed(
              Effect.gen(function* () {
                yield* monitor.begin
                const segmented = yield* Segments.render({
                  prepared,
                  cache: cache.value,
                  rasterizer: drawing,
                  span: { startFrame: offset, durationInFrames: count },
                  scene: named,
                  selection: span,
                  output,
                  silent,
                  parallel,
                  encoder: videoEncoder,
                  monitor,
                  measured,
                })
                return { encoder: segmented.encoder, segmented }
              }).pipe(Effect.withTracer(measured.tracer)),
            )
          }
          return yield* Effect.timed(
            Movie.frames(prepared, { ...selection, concurrency: parallel, transparent }).pipe(
              // A frame's wait starts once the encoder takes frames, after it has mixed the sound.
              Stream.onStart(monitor.begin),
              Stream.tap((frame) =>
                monitor
                  .drawn({
                    lane: 0,
                    index: frame.index,
                    picture: { width, height, rgba: frame.rgba, transparent: frame.transparent },
                    sceneMs: frame.sceneMs,
                    rasterMs: frame.rasterMs,
                    parts: measured.take(frame.frame),
                  })
                  .pipe(
                    Effect.andThen(
                      frame.index + 1 === frame.count ? monitor.phase("FFmpeg is finishing the file") : Effect.void,
                    ),
                  ),
              ),
              Stream.run(
                Movie.sink(prepared, {
                  ...selection,
                  output,
                  audio: !silent,
                  loudness: Option.getOrUndefined(loudness),
                  encoder: videoEncoder,
                }),
              ),
              // The encoder takes as many threads as frames are in flight: this process's share of the cores.
              Effect.provideService(MovieInternal.FramesInFlight, parallel),
              Effect.provideService(Rasterizer.Rasterizer, drawing),
              Effect.map((encoder) => ({ encoder, segmented: undefined })),
              Effect.withTracer(measured.tracer),
            ),
          )
        }),
      )
      const wallMs = Duration.toMillis(wallTime)
      // The render's CPU, taken with its end: what's done after to report on it isn't the render's.
      const cpu = { ms: (yield* Monitor.cpuTime) - cpuBefore, cores: yield* coresHere }
      const rss = yield* peakRssMiB
      // Sources slow enough to draw on threads, and how many of their frames did: counted now, the
      // render's, before anything is drawn again to report on it.
      const onThreads = new Map(yield* SourceThreads.Drawn)
      const breakdown = Screen.breakdown(render)
      // A part of a render in processes leaves measuring a frame alone and weighing the file to the
      // render that joins the parts.
      const part = (yield* Monitor.detect).mode === "part"
      // A part marks what it read as just used, so the parent's pruning drops it last, tells its
      // parent what it reused, and leaves pruning the cache to it.
      const reusing = Option.isNone(cache)
        ? undefined
        : part
          ? yield* cache.value.touch.pipe(
              Effect.andThen(cache.value.stats),
              Effect.flatMap((stats) => Console.error(Monitor.reusedPart(stats))),
              Effect.as(undefined),
            )
          : reusedOf(yield* cache.value.stats, yield* cache.value.prune, count, segmented)
      const alone = part
        ? undefined
        : yield* Monitor.spinning("measuring the slowest frame alone", aloneOf(prepared, breakdown))
      const found = Findings.findings({
        ...(yield* commandsOf(composition, yield* coresHere)),
        processes: 1,
        splits: MovieInternal.formatOf(output) !== "gif",
        cores: yield* coresHere,
        milliseconds: prepMs + wallMs,
        prepareMs: prepMs,
        prepareParts: measured.prepared(),
        breakdown,
        render,
        alone,
      })
      const spent = spentOf(
        breakdown,
        measured.prepared(),
        yield* contentsOf(prepared, breakdown),
        found,
        part ? undefined : yield* weightsOf(output, render),
      )
      yield* answer(
        {
          output,
          seconds: (prepMs + wallMs) / 1000,
          prepareSeconds: prepMs / 1000,
          sceneSeconds: render.sceneMs / 1000,
          rasterSeconds: render.rasterMs / 1000,
          ...cpuJson(cpu, prepMs + wallMs),
          ...(encoder === undefined ? {} : { ffmpeg: encoder }),
          ...(onThreads.size === 0 ? {} : { sourcesOnThreads: Object.fromEntries(onThreads) }),
          peakRssMiB: rss,
          ...(reusing === undefined ? {} : { incremental: reusing.json }),
          ...spent.json,
          ...aloneJson(alone),
        },
        [
          `Wrote ${output} · ${seconds(prepMs + wallMs)} total`,
          `Prepare ${seconds(prepMs)} · scene ${seconds(render.sceneMs)} · raster ${seconds(render.rasterMs)}`,
          ...(reusing === undefined ? [] : [reusing.line]),
          ...(encoder === undefined
            ? []
            : [
                `FFmpeg ${encoder.cpuSeconds.toFixed(3)}s CPU · ${encoder.wallSeconds.toFixed(3)}s wall (includes input wait)`,
              ]),
          ...(onThreads.size === 0
            ? []
            : [
                `Drawn on threads: ${Array.from(onThreads, ([source, frames]) => `${source} ${frames} frames`).join(", ")}`,
              ]),
          cpuLine(cpu, prepMs + wallMs),
          `Bun peak RSS: ${rss.toFixed(1)} MiB`,
          ...spent.lines,
        ],
        renderedOf(render, spent.card, {
          output,
          milliseconds: prepMs + wallMs,
          prepareMs: prepMs,
          sceneMs: render.sceneMs,
          rasterMs: render.rasterMs,
          ffmpeg: encoder,
          processes: 1,
          memory: rss,
          cpu,
        }),
      )
    },
    (effect, { composition, concurrency }) =>
      effect.pipe(
        Effect.provide([
          rasterizer,
          Movie.Encoder.layer,
          SourceThreads.layer(composition, Option.getOrUndefined(concurrency)),
        ]),
        Effect.scoped,
        answering,
      ),
  ),
).pipe(
  Command.withDescription("Export a composition to MP4, MOV, WebM or GIF with FFmpeg, or its sound alone to WAV"),
  Command.withExamples([
    { command: "corte render Film.ts --output out/film.mp4", description: "The whole film" },
    {
      command: "corte render Film.ts --scene title --silent --output out/title.mp4",
      description: "One shot, without sound",
    },
    {
      command: "corte render Film.ts --output out/film.mp4 --incremental --json",
      description: "A revision, reusing the frames earlier renders drew that are the same",
    },
    {
      command: "corte render Film.ts --output out/film.mp4 --processes 4 --json",
      description: "In four processes, for frames built in TypeScript",
    },
    {
      command: "corte render Film.ts --output out/mix.wav",
      description: "The sound alone, mixed as the movie would carry it, in a fraction of the time",
    },
  ]),
)
