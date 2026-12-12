import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Stream from "effect/Stream"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Composition from "@corte/core/Composition"
import * as MovieInternal from "@corte/core/internal/movie"
import * as Rate from "@corte/core/internal/rate"
import * as Reuse from "@corte/core/internal/reuse"
import * as Movie from "@corte/core/Movie"
import * as Rasterizer from "@corte/core/Rasterizer"
import type * as Monitor from "./terminal/monitor.ts"
import type * as CliMeasure from "./measure.ts"

// A render with --incremental, in segments: the movie is cut where its frames' keys say, and each
// segment kept encoded. A segment whose frames are those of a kept one, sources and videos giving
// what they gave, is joined into the movie as it was kept; the others are drawn, through the cache
// of frames, and encoded in runs, each with a keyframe where a segment starts, then cut into their
// segments without encoding again and kept. The sound is mixed once and laid under the whole.

/** What a render in segments did, besides its frames. */
export interface Segmented {
  /** What FFmpeg reported it took to encode the segments drawn, added up; none when none were. */
  readonly encoder: Movie.EncoderTimings
  readonly segments: number
  readonly reused: number
  /** Frames of the segments joined as they were kept: neither drawn nor read. */
  readonly framesReused: number
  /** Keying every frame to cut the movie, in milliseconds. */
  readonly planMs: number
}

/**
 * The most segments encoded in one run: their keyframes go to FFmpeg as one expression, about 14
 * bytes each, and one argument holds 128 KiB on Linux. A film of thousands of one-frame shots
 * encodes in several runs.
 */
export const segmentsPerRun = 1000

/** The first line FFmpeg's `-version` gives and the rest of what it says, as one string. */
const ffmpegVersion = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.string(ChildProcess.make("ffmpeg", ["-version"], { stdin: "ignore", stderr: "ignore" }))
}).pipe(Effect.orElseSucceed(() => "unknown"))

/** How many pictures the movie at `file` holds, counted from its packets, without decoding them. */
const picturesIn = (file: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const out = yield* spawner.string(
      ChildProcess.make(
        "ffprobe",
        [
          "-v",
          "error",
          "-count_packets",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=nb_read_packets",
          "-of",
          "csv=p=0",
          file,
        ],
        { stdin: "ignore", stderr: "ignore" },
      ),
    )
    return Number(out.trim())
  }).pipe(Effect.orElseSucceed(() => Number.NaN))

/**
 * Cuts `file`, encoded with a keyframe at each of `cuts` (its frames, from 0) and `frames` long,
 * into one movie for each stretch between them, without encoding again: their paths in order, or
 * nothing when FFmpeg can't, or doesn't cut where it was asked to.
 */
const split = Effect.fnUntraced(function* (
  file: string,
  cuts: ReadonlyArray<number>,
  frames: number,
  format: Movie.Format,
) {
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const base = file.slice(0, -path.extname(file).length)
  const code = yield* spawner
    .exitCode(
      ChildProcess.make(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-nostdin",
          "-y",
          "-i",
          file,
          "-map",
          "0:v:0",
          "-c",
          "copy",
          "-f",
          "segment",
          "-segment_frames",
          cuts.slice(1).join(","),
          "-segment_format",
          format,
          "-reset_timestamps",
          "1",
          `${base}-%05d.${format}`,
        ],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
      ),
    )
    .pipe(Effect.option)
  if (Option.isNone(code) || code.value !== 0) return Option.none<ReadonlyArray<string>>()
  // Each piece holds the frames it was cut for, or none is used.
  const pieces = cuts.map((_, index) => `${base}-${String(index).padStart(5, "0")}.${format}`)
  const counted = yield* Effect.forEach(pieces, picturesIn, { concurrency: 8 })
  const exact = counted.every((count, index) => count === (cuts[index + 1] ?? frames) - (cuts[index] ?? 0))
  return exact ? Option.some(pieces) : Option.none<ReadonlyArray<string>>()
})

/**
 * Renders `span` of `prepared` to `output` in segments through `cache`, drawing what's drawn with
 * `rasterizer`, which draws through the cache, and telling `monitor` of every frame.
 */
export const render = Effect.fnUntraced(function* <E>({
  prepared,
  cache,
  rasterizer,
  span,
  scene,
  selection,
  output,
  silent,
  parallel,
  encoder,
  monitor,
  measured,
}: {
  readonly prepared: Composition.Prepared<E>
  readonly cache: Reuse.Reuse
  readonly rasterizer: Rasterizer.Rasterizer["Service"]
  /** The frames rendered, in the composition's own. */
  readonly span: Movie.Span
  /** What was asked for, for the sound: a scene, a span of it or of the film. */
  readonly scene: string | undefined
  readonly selection: Movie.Span | undefined
  readonly output: string
  readonly silent: boolean
  readonly parallel: number
  readonly encoder?: Movie.H264Encoder | undefined
  readonly monitor: Monitor.Monitor
  readonly measured: CliMeasure.Measured
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const format = MovieInternal.formatOf(output)
  if (format === undefined || format === "gif") return yield* Effect.die(`${output} can't be joined from segments`)
  const transparent = MovieInternal.transparent(format)
  const { width, height, fps } = prepared.video
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "corte-segments-" })

  // Every frame keyed, as the cache keys it, to cut the movie where its frames say.
  yield* monitor.phase("keying frames")
  const [planTime, keys] = yield* Effect.timed(
    Effect.gen(function* () {
      const keyOf = yield* cache.keys(prepared.assets)
      return yield* Effect.forEach(
        Array.from({ length: span.durationInFrames }, (_, index) => index),
        (index) =>
          Effect.flatMap(prepared.sceneAt(Composition.FrameIndex.make(span.startFrame + index)), (frame) =>
            keyOf(frame, transparent ? undefined : "#000000"),
          ),
        { concurrency: parallel },
      )
    }),
  )
  const starts = new Set(
    prepared.scenes
      .map((shot) => shot.startFrame - span.startFrame)
      .filter((start) => start > 0 && start < span.durationInFrames),
  )
  const cuts = Reuse.cutsOf(keys, starts, Reuse.lengthsAt(fps))
  const encoding = JSON.stringify([
    yield* ffmpegVersion,
    format,
    ...(format === "mp4" ? [encoder ?? "libx264"] : []),
    width,
    height,
    Rate.ratio(fps),
  ])
  const segments = yield* Effect.forEach(cuts, (from, index) =>
    Effect.gen(function* () {
      const to = cuts[index + 1] ?? span.durationInFrames
      const frames = keys.slice(from, to)
      return {
        from,
        to,
        frames,
        key: yield* cache.segments.keyOf(encoding, frames),
        file: path.join(directory, `segment-${String(index).padStart(5, "0")}.${format}`),
      }
    }),
  )

  // The segments kept, written out to be joined, their frames shown as they were.
  yield* monitor.phase("reading segments")
  const found = yield* Effect.forEach(
    segments,
    (segment) => cache.segments.read(segment.key, prepared.assets, segment.file, segment.to - segment.from),
    { concurrency: 8 },
  )
  let framesReused = 0
  for (const [index, read] of found.entries()) {
    const segment = segments[index]
    if (read._tag !== "Reused" || segment === undefined) continue
    framesReused += segment.to - segment.from
    for (const [offset, color] of read.colors.entries()) {
      yield* monitor.drawn({ lane: 0, index: segment.from + offset, color: color < 0 ? undefined : color })
    }
  }
  yield* monitor.phase(undefined)

  // The others, in runs of consecutive ones, each drawn and encoded at once.
  // At most `segmentsPerRun` a run, so the keyframes FFmpeg is asked for fit in one argument.
  const runs: Array<Array<(typeof segments)[number]>> = []
  for (const [index, segment] of segments.entries()) {
    if (found[index]?._tag === "Reused") continue
    const last = runs.at(-1)
    const previous = last?.at(-1)
    const joins = last !== undefined && previous !== undefined && previous.to === segment.from
    if (joins && last.length < segmentsPerRun) last.push(segment)
    else runs.push([segment])
  }
  const pieces = new Map<number, ReadonlyArray<string>>()
  for (const [index, segment] of segments.entries()) {
    if (found[index]?._tag === "Reused") pieces.set(segment.from, [segment.file])
  }
  let cpuSeconds = 0
  let wallSeconds = 0
  let encoded = false
  for (const [index, run] of runs.entries()) {
    const first = run[0]
    const last = run.at(-1)
    if (first === undefined || last === undefined) continue
    const runSpan = { startFrame: span.startFrame + first.from, durationInFrames: last.to - first.from }
    const file = path.join(directory, `run-${String(index).padStart(5, "0")}.${format}`)
    const inner = run.map((segment) => segment.from - first.from)
    const timings = yield* Movie.frames(prepared, { span: runSpan, concurrency: parallel, transparent }).pipe(
      Stream.tap((frame) =>
        monitor.drawn({
          lane: 0,
          index: frame.frame - span.startFrame,
          picture: { width, height, rgba: frame.rgba, transparent: frame.transparent },
          sceneMs: frame.sceneMs,
          rasterMs: frame.rasterMs,
          parts: measured.take(frame.frame),
        }),
      ),
      Stream.run(Movie.sink(prepared, { span: runSpan, output: file, audio: false, encoder })),
      Effect.provideService(MovieInternal.KeyframesAt, inner),
      Effect.provideService(MovieInternal.FramesInFlight, parallel),
      Effect.provideService(Rasterizer.Rasterizer, rasterizer),
    )
    if (timings !== undefined) {
      encoded = true
      cpuSeconds += timings.cpuSeconds
      wallSeconds += timings.wallSeconds
    }
    // Cut into its segments and kept, each with its frames' colours; when it can't be cut, joined
    // whole and not kept.
    const cut = run.length === 1 ? Option.some([file]) : yield* split(file, inner, last.to - first.from, format)
    if (Option.isNone(cut)) {
      pieces.set(first.from, [file])
      continue
    }
    pieces.set(first.from, cut.value)
    yield* Effect.forEach(
      run,
      (segment, at) => {
        const piece = cut.value[at]
        if (piece === undefined) return Effect.void
        const colors = Array.from(monitor.render.colors.subarray(segment.from, segment.to))
        return cache.segments.keep(segment.key, segment.frames, piece, colors)
      },
      { discard: true },
    )
  }

  // The pieces in order, over the sound mixed once.
  const ordered = [...pieces.entries()].sort(([a], [b]) => a - b).flatMap(([, files]) => files)
  const [head, ...rest] = ordered
  if (head === undefined) return yield* Effect.die("a render in segments has at least one frame")
  yield* monitor.phase("mixing the sound")
  const sound = path.join(directory, "soundtrack.wav")
  const mixed = silent
    ? false
    : yield* Movie.soundtrack(prepared, {
        output: sound,
        ...(scene === undefined ? {} : { scene }),
        ...(selection === undefined ? {} : { span: selection }),
      })
  yield* monitor.phase(`joining ${ordered.length} segments${mixed ? " over the sound" : ""}`)
  yield* Movie.join([head, ...rest], { output, soundtrack: mixed ? sound : undefined })
  const segmented: Segmented = {
    encoder: encoded ? { cpuSeconds, wallSeconds } : undefined,
    segments: segments.length,
    reused: found.filter((read) => read._tag === "Reused").length,
    framesReused,
    planMs: Duration.toMillis(planTime),
  }
  return segmented
})
