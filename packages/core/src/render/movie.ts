import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as PlatformError from "effect/PlatformError"
import * as Ref from "effect/Ref"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Sink from "effect/Sink"
import * as Stream from "effect/Stream"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import { linesHeard, recordingsHeard, soundtrack as clipsOf } from "../internal/film-sound.ts"
import { heardOf } from "../internal/heard.ts"
import type { Timing } from "../internal/timeline.ts"
import { FfmpegUnavailableError } from "../internal/ffmpeg.ts"
import * as Meter from "../internal/loudness.ts"
import * as Measure from "../internal/measure.ts"
import {
  clearMargin,
  defaultConcurrency,
  formatOf,
  FramesInFlight,
  KeyframesAt,
  platformLoudness,
  select,
  transparent,
} from "../internal/movie.ts"
import * as Rate from "../internal/rate.ts"
import { pcm16 } from "../internal/wav.ts"
import * as Words from "../internal/words.ts"
import * as Yuv from "../internal/yuv.ts"
import type { Sound, SpeechError } from "../speech/synthesizer.ts"
import * as Composition from "../composition.ts"
import * as Moment from "../moment.ts"
import * as Output from "./output.ts"
import { type DrawError, Rasterizer } from "./rasterizer.ts"
import * as Soundtrack from "./soundtrack.ts"

/**
 * What a movie is written as, from its file's extension: H.264 MP4, ProRes 4444 MOV and VP9 WebM
 * (both keep transparency, for overlays), or an animated GIF.
 *
 * @category rendering
 */
export const Format = Schema.Literals(["mp4", "mov", "webm", "gif"])
export type Format = typeof Format.Type

/**
 * The H.264 encoder FFmpeg uses for MP4 output: `libx264` on the CPU (default), `h264_nvenc` on
 * NVIDIA GPUs, or `h264_videotoolbox` on macOS.
 *
 * @category rendering
 */
export const H264Encoder = Schema.Literals(["libx264", "h264_nvenc", "h264_videotoolbox"])
export type H264Encoder = typeof H264Encoder.Type

// Why FFmpeg didn't write the movie.

/**
 * The output's extension isn't `.mp4`, `.mov`, `.webm` or `.gif`.
 *
 * @category errors
 */
export class UnsupportedFormatError extends Schema.TaggedError<UnsupportedFormatError>(
  "corte/Movie/UnsupportedFormatError",
)("UnsupportedFormatError", { output: Schema.String }) {
  override get message(): string {
    return `Cannot tell the format of ${this.output}: use .mp4, .mov, .webm or .gif`
  }
}

/**
 * An explicit H.264 encoder needs an MP4 output.
 *
 * @category errors
 */
export class EncoderRequiresMp4Error extends Schema.TaggedError<EncoderRequiresMp4Error>(
  "corte/Movie/EncoderRequiresMp4Error",
)("EncoderRequiresMp4Error", { output: Schema.String, encoder: H264Encoder }) {
  override get message(): string {
    return `The H.264 encoder ${this.encoder} requires .mp4 output: change ${this.output} to .mp4 or omit the encoder choice`
  }
}

/**
 * The format needs an even width and height, and the composition's aren't.
 *
 * @category errors
 */
export class OddDimensionsError extends Schema.TaggedError<OddDimensionsError>("corte/Movie/OddDimensionsError")(
  "OddDimensionsError",
  { format: Format, width: Schema.Int, height: Schema.Int },
) {
  override get message(): string {
    return `${this.format.toUpperCase()} needs even dimensions; got ${this.width}×${this.height}`
  }
}

export { FfmpegUnavailableError }

/**
 * FFmpeg exited with an error, or stopped taking frames: `log` holds the end of what it printed.
 *
 * @category errors
 */
export class FfmpegFailedError extends Schema.TaggedError<FfmpegFailedError>("corte/Movie/FfmpegFailedError")(
  "FfmpegFailedError",
  {
    exitCode: Schema.optionalKey(Schema.Int),
    /** The end of FFmpeg's log. */
    log: Schema.String,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.exitCode === undefined
      ? `FFmpeg did not finish: ${this.log}`
      : `FFmpeg exited with code ${this.exitCode}.\n${this.log}`
  }
}

/**
 * A frame's pixels aren't `width` by `height` of RGBA.
 *
 * @category errors
 */
export class WrongFrameSizeError extends Schema.TaggedError<WrongFrameSizeError>("corte/Movie/WrongFrameSizeError")(
  "WrongFrameSizeError",
  { frame: Schema.Int, bytes: Schema.Int, expected: Schema.Int },
) {
  override get message(): string {
    return `Frame ${this.frame} has ${this.bytes} bytes; expected ${this.expected} bytes of RGBA`
  }
}

/**
 * The frame stream ended early, or ran past the movie's length.
 *
 * @category errors
 */
export class WrongFrameCountError extends Schema.TaggedError<WrongFrameCountError>("corte/Movie/WrongFrameCountError")(
  "WrongFrameCountError",
  { received: Schema.Int, expected: Schema.Int },
) {
  override get message(): string {
    const given = this.received > this.expected ? "ran past them" : `ended after ${this.received}`
    return `The movie has ${this.expected} frames, and its frame stream ${given}: draw the frames of the scene and span it's written for`
  }
}

/**
 * A frame given to `Movie.sink` isn't the one it writes next: `Movie.frames` drew another scene or
 * span than the sink was given.
 *
 * @category errors
 */
export class UnexpectedFrameError extends Schema.TaggedError<UnexpectedFrameError>("corte/Movie/UnexpectedFrameError")(
  "UnexpectedFrameError",
  { expected: Schema.Int, received: Schema.Int },
) {
  override get message(): string {
    return `Movie.sink writes frame ${this.expected} next and was given frame ${this.received}: give Movie.frames the scene and span you give Movie.sink`
  }
}

/**
 * A frame given to `Movie.sink` was drawn for another format: over black for a MOV or a WebM, which
 * keep what nothing draws on transparent, or transparent for an MP4 or a GIF, which can't.
 *
 * @category errors
 */
export class WrongTransparencyError extends Schema.TaggedError<WrongTransparencyError>(
  "corte/Movie/WrongTransparencyError",
)("WrongTransparencyError", { output: Schema.String, frame: Schema.Int, transparent: Schema.Boolean }) {
  override get message(): string {
    return this.transparent
      ? `${this.output} can't keep transparency, and frame ${this.frame} was drawn transparent: leave transparent out of Movie.frames`
      : `${this.output} keeps transparency, and frame ${this.frame} was drawn over black: give Movie.frames { transparent: true }`
  }
}

/**
 * The movie couldn't be written: its format, its size, FFmpeg, or the frames it was given. `reason`
 * says which.
 *
 * @category errors
 */
export class EncoderError extends Schema.TaggedError<EncoderError>("corte/Movie/EncoderError")("EncoderError", {
  reason: Schema.Union([
    UnsupportedFormatError,
    EncoderRequiresMp4Error,
    OddDimensionsError,
    FfmpegUnavailableError,
    FfmpegFailedError,
    WrongFrameSizeError,
    WrongFrameCountError,
    UnexpectedFrameError,
    WrongTransparencyError,
  ]),
}) {
  override readonly cause = this.reason

  override get message(): string {
    return this.reason.message
  }
}

const encoderError = (reason: EncoderError["reason"]) => new EncoderError({ reason })

const decodeH264Encoder = Schema.decodeUnknownEffect(H264Encoder)
const decodeOutput = Effect.fnUntraced(function* (output: string, requested: H264Encoder | undefined) {
  const format = formatOf(output)
  if (format === undefined) return yield* encoderError(new UnsupportedFormatError({ output }))
  const encoder = requested === undefined ? undefined : yield* decodeH264Encoder(requested)
  if (encoder !== undefined && format !== "mp4") {
    return yield* encoderError(new EncoderRequiresMp4Error({ output, encoder }))
  }
  return { format, encoder }
})

const timings = (stderr: string) => {
  const match = /bench:\s+utime=([\d.]+)s stime=([\d.]+)s rtime=([\d.]+)s/.exec(stderr)
  if (match === null) return undefined
  const [, user, system, wall] = match
  return { cpuSeconds: Number(user) + Number(system), wallSeconds: Number(wall) }
}

const describe = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

// Frames are sRGB. FFmpeg turns RGB into YUV with BT.601's matrix unless told otherwise and marks
// no colour space, so a player that takes an HD film for BT.709, as most do, showed #FF0000 as
// (255, 24, 0), and Apple's players lifted a mid grey of 128 to 138 under BT.709's transfer curve.
// Convert with BT.709's matrix into the limited range, and mark the primaries as BT.709 and the
// curve as sRGB's, which the samples still follow. The marks go on the frames: there, they win over
// FFmpeg's own -color_* options.
const bt709 = [
  "-vf",
  "setparams=color_primaries=bt709:color_trc=iec61966-2-1,scale=out_color_matrix=bt709:out_range=tv",
]
// Frames corte converted to YUV itself are already BT.709 in the limited range: they're only marked.
const markedBt709 = ["-vf", "setparams=color_primaries=bt709:color_trc=iec61966-2-1:colorspace=bt709:range=tv"]

// Frames converting to YUV at once. One takes under a millisecond at 1080p, so two keep ahead of
// any encoder, and each one more would only hold another frame's pixels.
const framesConverting = 2

const mp4EncoderArgs = (encoder: H264Encoder, pixelsPerSecond: number): ReadonlyArray<string> => {
  switch (encoder) {
    case "libx264":
      return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18"]
    case "h264_nvenc":
      return ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "18", "-b:v", "0", "-bf", "0"]
    case "h264_videotoolbox":
      // VideoToolbox's constant-quality mode needs an ARM64 FFmpeg. Use the same bitrate policy
      // on both Mac architectures, scaled to the amount of video being encoded.
      return [
        "-c:v",
        "h264_videotoolbox",
        "-b:v",
        String(Math.max(100_000, Math.round(pixelsPerSecond * 0.15))),
        "-bf",
        "0",
      ]
  }
}

const videoArgs = (
  format: Format,
  converted: boolean,
  encoder: H264Encoder,
  pixelsPerSecond: number,
): ReadonlyArray<string> => {
  switch (format) {
    case "mp4":
      return [
        ...(converted ? markedBt709 : bt709),
        ...mp4EncoderArgs(encoder, pixelsPerSecond),
        "-pix_fmt",
        "yuv420p",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
      ]
    case "mov":
      return [
        ...bt709,
        "-c:v",
        "prores_ks",
        "-profile:v",
        "4444",
        "-pix_fmt",
        "yuva444p10le",
        "-vendor",
        "apl0",
        "-f",
        "mov",
      ]
    case "webm":
      return [
        ...bt709,
        "-c:v",
        "libvpx-vp9",
        "-pix_fmt",
        "yuva420p",
        "-crf",
        "28",
        "-b:v",
        "0",
        "-row-mt",
        "1",
        "-deadline",
        "good",
        "-cpu-used",
        "4",
        "-auto-alt-ref",
        "0",
        "-f",
        "webm",
      ]
    case "gif":
      return ["-f", "gif"]
  }
}

const decodeSpec = Schema.decodeUnknownEffect(Composition.Spec)

/**
 * What `Movie.write` writes a movie from: its format, the path, the RGBA frames in order, its sound
 * and its title.
 *
 * @category rendering
 */
export interface WriteOptions<E> {
  /**
   * Its format and length: a prepared composition's `video`, or one written as numbers,
   * `{ width: 1920, height: 1080, fps: 30000 / 1001, durationInFrames: 90 }`, decoded here.
   */
  readonly video: typeof Composition.Spec.Encoded
  readonly output: string
  readonly frames: Stream.Stream<Uint8Array, E>
  /**
   * A WAV laid under the picture, such as `Movie.soundtrack` writes: cut to the picture's length, or
   * padded with silence to it. Without one the movie is silent, as a GIF always is.
   */
  readonly soundtrack?: string | undefined
  readonly title?: string | undefined
  /** H.264 encoder for MP4 output (`libx264` by default). Leave it out for other formats. */
  readonly encoder?: H264Encoder | undefined
}

/**
 * Fails with the frame stream's own error when it stops early, with an `EncoderError` when FFmpeg
 * does, and with a `SchemaError` for a `video` that doesn't decode, such as `fps: 29.97`.
 *
 * @category rendering
 */
export const write = Effect.fn("Movie.write")(function* <E>({
  video,
  output,
  frames,
  soundtrack,
  title,
  encoder: requested,
}: WriteOptions<E>) {
  const { format, encoder = "libx264" } = yield* decodeOutput(output, requested)
  const { width, height, fps, durationInFrames } = yield* decodeSpec(video)
  if ((format === "mp4" || format === "webm") && (width % 2 !== 0 || height % 2 !== 0)) {
    return yield* encoderError(new OddDimensionsError({ format, width, height }))
  }

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* Output.publish(
    output,
    Effect.fnUntraced(function* (temporary) {
      const path = yield* Path.Path
      // GIFs have no sound; the others take the soundtrack in their own codec, as long as the picture.
      const samples = Rate.firstSample(durationInFrames, sampleRate, fps)
      const sound =
        format === "gif" || soundtrack === undefined
          ? { inputs: [], output: ["-an"] }
          : {
              inputs: ["-i", path.resolve(soundtrack)],
              output: [
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-af",
                `aresample=${sampleRate},apad=whole_len=${samples},atrim=end_sample=${samples}`,
                ...(format === "webm"
                  ? ["-c:a", "libopus", "-b:a", "160k"]
                  : // Preserve sample-accurate audio duration in the MP4 and MOV edit lists.
                    ["-c:a", "aac", "-b:a", "192k", "-movie_timescale", String(sampleRate)]),
              ],
            }
      const frameBytes = width * height * 4
      const threads = (yield* FramesInFlight) ?? (yield* defaultConcurrency)
      // Keyframes where they're asked for, each starting a group of pictures none before it refer to.
      const keyframes = (yield* KeyframesAt)?.filter((frame) => frame > 0 && frame < durationInFrames) ?? []
      const cuts =
        keyframes.length === 0 || format === "gif"
          ? []
          : [
              "-force_key_frames",
              `expr:${keyframes.map((frame) => `eq(n,${frame})`).join("+")}`,
              ...(format === "mp4" && encoder !== "h264_videotoolbox" ? ["-forced-idr", "1"] : []),
            ]
      const toYuv = format === "mp4" ? yield* Yuv.toYuv420 : Option.none<Yuv.ToYuv420>()
      yield* Effect.annotateCurrentSpan({
        "corte.encoder.threads": threads,
        "corte.encoder.converts": Option.isSome(toYuv) ? "corte" : "ffmpeg",
      })
      const supplied = yield* Ref.make(0)
      const frameFailure = yield* Ref.make(Option.none<Cause.Cause<E | EncoderError>>())
      const stdin = frames.pipe(
        Stream.mapEffect(
          Effect.fnUntraced(function* (bytes) {
            const index = yield* Ref.get(supplied)
            if (bytes.byteLength !== frameBytes) {
              return yield* encoderError(
                new WrongFrameSizeError({ frame: index, bytes: bytes.byteLength, expected: frameBytes }),
              )
            }
            if (index === durationInFrames) {
              return yield* encoderError(new WrongFrameCountError({ received: index + 1, expected: durationInFrames }))
            }
            yield* Ref.set(supplied, index + 1)
            return bytes
          }),
        ),
        // An MP4's frames go to FFmpeg as YUV 4:2:0, converted here off the main thread and still in
        // order, so FFmpeg's one thread that converts doesn't hold back the ones that encode.
        (checked) =>
          Option.match(toYuv, {
            onNone: () => checked,
            onSome: (convert) =>
              checked.pipe(Stream.mapEffect((rgba) => convert(rgba, width, height), { concurrency: framesConverting })),
          }),
        // The process API takes only PlatformError on stdin; keep the original to report it unchanged,
        // whole: a failure of a stream run into a Sink reaches here as a defect that Stream.run restores.
        Stream.tapCause((cause) => Ref.set(frameFailure, Option.some(cause))),
        Stream.mapError((cause) =>
          PlatformError.systemError({
            _tag: "Unknown",
            module: "Movie",
            method: "feedFrames",
            description: describe(cause),
            cause,
          }),
        ),
      )

      // A GIF needs a palette made from all its frames, so FFmpeg holds them until the end.
      const picture =
        format === "gif"
          ? [
              "-filter_complex",
              "[0:v]split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4",
            ]
          : []
      const command = ChildProcess.make(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "info",
          "-nostats",
          "-benchmark",
          "-nostdin",
          "-y",
          ...(sound.inputs.length === 0 ? [] : ["-xerror"]),
          "-f",
          "rawvideo",
          "-pixel_format",
          Option.isSome(toYuv) ? "yuv420p" : "rgba",
          "-video_size",
          `${width}x${height}`,
          "-framerate",
          // The rate as a ratio, `30000/1001`, so FFmpeg keeps it exactly.
          Rate.ratio(fps),
          "-i",
          "pipe:0",
          ...sound.inputs,
          ...picture,
          ...sound.output,
          ...(title === undefined ? [] : ["-metadata", `title=${title}`]),
          "-threads",
          String(threads),
          ...videoArgs(format, Option.isSome(toYuv), encoder, width * height * fps),
          ...cuts,
          temporary,
        ],
        { stdin, stdout: "ignore", forceKillAfter: "2 seconds" },
      )

      const child = yield* spawner
        .spawn(command)
        .pipe(Effect.mapError((cause) => encoderError(new FfmpegUnavailableError({ tool: "ffmpeg", cause }))))
      const [status, stderr] = yield* Effect.all(
        [
          Effect.exit(child.exitCode),
          child.stderr.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (tail, part) => (tail + part).slice(-8192),
            ),
          ),
        ],
        { concurrency: 2 },
      )
      const stopped = yield* Ref.get(frameFailure)
      if (Option.isSome(stopped)) return yield* Effect.failCause(stopped.value)
      const log = stderr.trim().split("\n").slice(-8).join("\n")
      if (Exit.isFailure(status)) {
        return yield* encoderError(new FfmpegFailedError({ log, cause: Cause.squash(status.cause) }))
      }
      if (status.value !== 0) return yield* encoderError(new FfmpegFailedError({ exitCode: status.value, log }))
      const received = yield* Ref.get(supplied)
      if (received !== durationInFrames) {
        return yield* encoderError(new WrongFrameCountError({ received, expected: durationInFrames }))
      }
      return timings(stderr)
    }, Effect.scoped),
  )
})

type Written = ReturnType<typeof write<never>>

type Mixed = ReturnType<typeof mixed<never>>

/**
 * What `Encoder`'s `mix` mixes: the frames of the film a movie is, or all of them, and how loud it's
 * delivered.
 *
 * @category rendering
 */
export interface MixOptions extends Delivery {
  readonly segment?: Span | undefined
}

/**
 * How a movie is made from its frames and its sound: `mix` mixes a film's sound into a WAV, as loud
 * as it's delivered, which lasts as long as the Scope, or gives none when it plays nothing, and `write` encodes an RGBA frame
 * stream with that soundtrack under it, through FFmpeg.
 *
 * `write` fails as its frame stream does, cause and all. In `Movie.sink`, that stream's failure
 * arrives as a defect that `Stream.run` turns back into the failure it was, so an `Encoder` of your
 * own passes the stream's causes on unchanged rather than catching its defects.
 *
 * @category services
 */
export class Encoder extends Context.Service<
  Encoder,
  {
    readonly write: <E>(options: WriteOptions<E>) => Effect.Effect<Effect.Success<Written>, E | Effect.Error<Written>>
    readonly mix: <E>(
      prepared: Composition.Prepared<E>,
      options?: MixOptions,
    ) => Effect.Effect<Effect.Success<Mixed>, Effect.Error<Mixed>, Scope.Scope>
  }
>()("corte/Movie/Encoder") {
  static readonly layer = Layer.effect(
    Encoder,
    Effect.gen(function* () {
      const platform = yield* Effect.context<
        ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
      >()
      return Encoder.of({
        write: <E>(options: WriteOptions<E>) => write(options).pipe(Effect.provideContext(platform)),
        mix: <E>(prepared: Composition.Prepared<E>, options?: MixOptions) =>
          mixed(prepared, options).pipe(Effect.provideContext(platform)),
      })
    }),
  )
}

/**
 * A stretch of frames: `durationInFrames` of them from `startFrame`.
 *
 * @category rendering
 */
export interface Span {
  readonly startFrame: number
  readonly durationInFrames: number
}

/**
 * Movies rendered from consecutive parts of one composition, joined end to end without encoding
 * the picture again, with `soundtrack`, a WAV such as `soundtrack` writes, laid under them. It's how
 * `corte render --processes` puts together what its processes render. MP4, MOV and WebM; a GIF's
 * palette comes from all of its frames, so it renders in one piece.
 *
 * @category rendering
 */
export const join = Effect.fn("Movie.join")(function* (
  parts: readonly [string, ...Array<string>],
  {
    output,
    soundtrack: sound,
    title,
  }: { readonly output: string; readonly soundtrack?: string | undefined; readonly title?: string | undefined },
) {
  const format = formatOf(output)
  if (format === undefined || format === "gif") return yield* encoderError(new UnsupportedFormatError({ output }))
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  return yield* Output.publish(
    output,
    Effect.fnUntraced(function* (temporary) {
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "corte-join-" })
      const list = path.join(directory, "parts.txt")
      // The concat demuxer's own quoting: a quote inside a path closes, escapes and reopens.
      yield* fs.writeFileString(
        list,
        parts.map((part) => `file '${path.resolve(part).replaceAll("'", String.raw`'\''`)}'\n`).join(""),
      )
      const audio =
        sound === undefined
          ? ["-an"]
          : [
              "-map",
              "1:a:0",
              ...(format === "webm" ? ["-c:a", "libopus", "-b:a", "160k"] : ["-c:a", "aac", "-b:a", "192k"]),
            ]
      const command = ChildProcess.make(
        "ffmpeg",
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-nostdin",
          "-y",
          "-f",
          "concat",
          "-safe",
          "0",
          "-i",
          list,
          ...(sound === undefined ? [] : ["-i", path.resolve(sound)]),
          "-map",
          "0:v:0",
          "-c:v",
          "copy",
          ...audio,
          ...(format === "mp4" ? ["-movflags", "+faststart"] : []),
          ...(title === undefined ? [] : ["-metadata", `title=${title}`]),
          "-f",
          format,
          temporary,
        ],
        { stdout: "ignore" },
      )
      const child = yield* spawner
        .spawn(command)
        .pipe(Effect.mapError((cause) => encoderError(new FfmpegUnavailableError({ tool: "ffmpeg", cause }))))
      const [code, stderr] = yield* Effect.all(
        [
          child.exitCode.pipe(
            Effect.mapError((cause) => encoderError(new FfmpegUnavailableError({ tool: "ffmpeg", cause }))),
          ),
          child.stderr.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (tail, part) => (tail + part).slice(-8192),
            ),
            Effect.orElseSucceed(() => ""),
          ),
        ],
        { concurrency: 2 },
      )
      if (code !== 0) {
        return yield* encoderError(
          new FfmpegFailedError({ exitCode: code, log: stderr.trim().split("\n").slice(-8).join("\n") }),
        )
      }
    }, Effect.scoped),
  )
})

const { sampleRate } = Soundtrack
// What a prepared film plays, as clips for the mix, and the changes made to its roles and its master:
// nothing for a composition drawn frame by frame.
const clipsOfPrepared = <E>(prepared: Composition.Prepared<E>): Soundtrack.Mixing =>
  prepared.layout === undefined ? { clips: [], strips: {} } : clipsOf(prepared.layout, prepared.video.fps)

// The video a segment of a prepared composition is, and where it is in the whole.
const windowOf = <E>(prepared: Composition.Prepared<E>, segment: Span | undefined) => ({
  video: segment === undefined ? prepared.video : { ...prepared.video, durationInFrames: segment.durationInFrames },
  window:
    segment === undefined
      ? undefined
      : { startFrame: Composition.FrameIndex.make(segment.startFrame), totalFrames: prepared.video.durationInFrames },
})

// Mixes clips into a 16-bit WAV at `file`, as long as the segment and as loud as it's delivered.
const mixInto = Effect.fnUntraced(function* <E>(
  file: string,
  prepared: Composition.Prepared<E>,
  { clips, strips }: Soundtrack.Mixing,
  { segment, loudness }: MixOptions,
) {
  const audio = Soundtrack.mix({ clips, strips, loudness, ...windowOf(prepared, segment) })
  yield* (yield* FileSystem.FileSystem).writeFile(file, pcm16(audio, Soundtrack.sampleRate))
})

/**
 * The loudness a film's sound can be delivered at, in LUFS: −14 as video platforms play it, −16 for
 * podcasts, −23 for broadcast (EBU R 128). From −70, under which BS.1770 hears silence, to 0.
 *
 * @category rendering
 */
export const Loudness = Schema.Finite.check(
  Schema.isBetween(Meter.range, {
    message: `A loudness is from ${Meter.range.minimum} to ${Meter.range.maximum} LUFS, such as -14 as video platforms play it`,
  }),
)
const decodeLoudness = (loudness: number | undefined) =>
  loudness === undefined ? Effect.undefined : Schema.decodeEffect(Loudness)(loudness)

/**
 * How loud a film's sound is delivered: `loudness`, the integrated loudness in LUFS the whole film's
 * mix is brought to, as platforms measure it. A scene or a span rendered alone gets the film's gain,
 * so it sounds as it does in the film. The mix is turned by one gain after the master's own changes
 * and before its limiter, so no peak passes the limiter's ceiling and the voices stand as far over
 * the music, and `Movie.listen` with the same `loudness` measures what's delivered. It's turned up
 * no further than where the limiter would pull its peaks down more than 3 dB: a mix with loud peaks
 * over quiet parts stays short of its loudness, and `Movie.listen` says by how much. Without it,
 * the mix is delivered as it's mixed.
 *
 * Where it's delivered is the render's to say: the same film goes out at −14 for the web and −23
 * for broadcast. A `Mix.loudness` on the master instead is the film's own level, which every
 * delivery starts from.
 *
 * @category rendering
 */
export interface Delivery {
  readonly loudness?: number | undefined
}

/**
 * Where `Movie.soundtrack` writes the WAV, which part of the film's sound, a scene's or a span's
 * only, as a movie of them would carry it, or all of it, and how loud.
 *
 * @category rendering
 */
export interface SoundtrackOptions extends Selection, Delivery {
  readonly output: string
}

/**
 * A film's mixed soundtrack as a 48 kHz WAV, as its movie would carry it: every sound and line it
 * plays, from the sample each starts on, the music ducked under the voices. Nothing, and `false`,
 * when it plays none, as a composition drawn frame by frame doesn't.
 *
 * @category rendering
 */
export const soundtrack = Effect.fn("Movie.soundtrack")(function* <E>(
  prepared: Composition.Prepared<E>,
  { output, scene, span, loudness }: SoundtrackOptions,
) {
  const delivered = yield* decodeLoudness(loudness)
  const segment = yield* select(prepared, { scene, span })
  const mixing = clipsOfPrepared(prepared)
  if (mixing.clips.length === 0) return false
  return yield* Output.publish(output, (temporary) =>
    Effect.as(mixInto(temporary, prepared, mixing, { segment, loudness: delivered }), true),
  )
})

// A prepared film's sound mixed into a WAV in a directory of its own, for as long as the Scope.
const mixed = Effect.fnUntraced(function* <E>(prepared: Composition.Prepared<E>, options: MixOptions = {}) {
  const mixing = clipsOfPrepared(prepared)
  if (mixing.clips.length === 0) return Option.none<string>()
  const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "corte-mix-" })
  const file = (yield* Path.Path).join(directory, "soundtrack.wav")
  yield* mixInto(file, prepared, mixing, options)
  return Option.some(file)
})

// Rendering: a prepared composition, through the Rasterizer and the Encoder, to a movie.

/**
 * How many frames are built and rasterized at once. Frames still reach the encoder in order.
 *
 * @category rendering
 */
export const Concurrency = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }))
const decodeConcurrency = Schema.decodeUnknownEffect(Concurrency)

/**
 * The part of a composition a render covers, in its own frames: a scene's, a span of the
 * composition's or of that scene's, or all of it.
 *
 * @category rendering
 */
export interface Selection {
  readonly scene?: string | undefined
  /** Only these frames: of the composition, or of `scene` when one is named. */
  readonly span?: Span | undefined
}

/**
 * One frame of a render: where it is in the composition, and among the frames drawn, for a progress
 * bar; its RGBA pixels, `width × height × 4` bytes, transparent where nothing draws or over black;
 * and how long it took to build its Scene IR and to rasterize it.
 *
 * @category rendering
 */
export interface Frame {
  /** Its frame in the composition. */
  readonly frame: Composition.FrameIndex
  /** Its place among the frames drawn, from 0. */
  readonly index: number
  /** How many frames are drawn. */
  readonly count: number
  readonly rgba: Uint8Array
  /** Whether what nothing draws is left transparent, as `Movie.frames`' `transparent` asks. */
  readonly transparent: boolean
  readonly sceneMs: number
  readonly rasterMs: number
}

/**
 * How `Movie.frames` draws.
 *
 * @category rendering
 */
export interface FramesOptions extends Selection {
  /** Frames in flight at once; one per core by default. They still come out in order. */
  readonly concurrency?: number | undefined
  /**
   * Leaves what nothing draws on transparent, for a MOV or a WebM to keep. Without it, frames are
   * drawn over black, as an MP4 or a GIF shows them.
   */
  readonly transparent?: boolean | undefined
}

/**
 * A prepared composition's frames, built and rasterized by the `Rasterizer`, `concurrency` at once
 * and in order: all of them, or a `scene`'s or a `span`'s. Pipe them into `Movie.sink` to write a
 * movie, through whatever watches or changes them on the way, such as a progress bar's
 * `Stream.tap`; `Movie.render` does both at once.
 *
 * ```ts
 * import { Effect, Stream } from "effect"
 * import { Composition, Movie } from "corte-video"
 *
 * declare const prepared: Composition.Prepared<never>
 *
 * const film = Movie.frames(prepared).pipe(
 *   Stream.tap(({ frame }) => Effect.log(`frame ${frame}`)),
 *   Stream.run(Movie.sink(prepared, { output: "film.mp4" })),
 * )
 * ```
 *
 * @category rendering
 */
export const frames = <E>(
  prepared: Composition.Prepared<E>,
  options: FramesOptions = {},
): Stream.Stream<Frame, E | DrawError | Composition.FrameError | Schema.SchemaError, Rasterizer> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const rasterizer = yield* Rasterizer
      const parallel = yield* decodeConcurrency(options.concurrency ?? (yield* defaultConcurrency))
      const segment = yield* select(prepared, options)
      const canvas = yield* rasterizer.prepare(prepared.assets)
      const startFrame = segment?.startFrame ?? 0
      const count = segment?.durationInFrames ?? prepared.video.durationInFrames
      const transparent = options.transparent === true
      const background = transparent ? {} : { background: "#000000" }
      const draw = Effect.fnUntraced(function* (index: number) {
        const frame = Composition.FrameIndex.make(startFrame + index)
        const [sceneTime, scene] = yield* Effect.timed(prepared.sceneAt(frame))
        const [rasterTime, rgba] = yield* Effect.timed(
          canvas
            .rgba(scene, background)
            .pipe(Effect.catchTag("TextWithoutFontError", (error) => Effect.fail(error.inFrame(frame)))),
        )
        const drawn: Frame = {
          frame,
          index,
          count,
          rgba,
          transparent,
          sceneMs: Duration.toMillis(sceneTime),
          rasterMs: Duration.toMillis(rasterTime),
        }
        return drawn
      })
      // Each frame in a span of its own, which what draws it reports to.
      const traced = (index: number) =>
        draw(index).pipe(Effect.withSpan(Measure.frame, { attributes: { frame: startFrame + index } }))
      // Ordered concurrency keeps at most `parallel` frames in flight, behind whoever pulls them.
      return Stream.range(0, count - 1, 1).pipe(Stream.mapEffect(traced, { concurrency: parallel }))
    }),
  ).pipe(Stream.withSpan("Movie.frames"))

/**
 * How `Movie.sink` writes: where, in the format the extension asks for, which part of the
 * composition its frames are, and whether with sound, and how loud.
 *
 * @category rendering
 */
export interface SinkOptions extends Selection, Delivery {
  readonly output: string
  readonly title?: string | undefined
  /** `false` leaves the sound out, for parts whose soundtrack is laid under them when they're joined. */
  readonly audio?: boolean | undefined
  /** H.264 encoder for MP4 output (`libx264` by default). Leave it out for other formats. */
  readonly encoder?: H264Encoder | undefined
}

/**
 * What FFmpeg reports it took to encode a movie, when it does.
 *
 * @category rendering
 */
export type EncoderTimings = Effect.Success<Written>

/**
 * Writes the frames it's given as a movie of a prepared composition, with its mixed sound under
 * them, through the `Encoder`: the frames of the part of it `scene` and `span` select, in order and
 * drawn for its format, as `Movie.frames` gives them for the same selection, transparent for a MOV
 * or a WebM. A frame out of place fails with `UnexpectedFrameError`, one drawn for another format
 * with `WrongTransparencyError`, and too few or too many with `WrongFrameCountError`. Ends with what
 * FFmpeg reports it took.
 *
 * @category rendering
 */
export const sink = <E>(
  prepared: Composition.Prepared<E>,
  options: SinkOptions,
): Sink.Sink<
  EncoderTimings,
  Pick<Frame, "frame" | "rgba" | "transparent">,
  never,
  EncoderError | Composition.FrameError | Schema.SchemaError | Effect.Error<Written>,
  Encoder
> =>
  Sink.fromTransform((upstream) =>
    Effect.gen(function* () {
      const encoder = yield* Encoder
      const { output, title, audio = true } = options
      const { format, encoder: selectedEncoder } = yield* decodeOutput(output, options.encoder)
      const loudness = yield* decodeLoudness(options.loudness)
      const segment = yield* select(prepared, options)
      const { video } = windowOf(prepared, segment)
      const sound =
        audio && format !== "gif" ? yield* encoder.mix(prepared, { segment, loudness }) : Option.none<string>()
      const startFrame = segment?.startFrame ?? 0
      const kept = transparent(format)
      const given = yield* Ref.make(0)
      // Each frame is the one the movie has next, drawn for its format, and they're all there.
      const pictures = Stream.fromPull(Effect.succeed(upstream)).pipe(
        Stream.mapEffect(({ frame, rgba, transparent: drawn }) =>
          Effect.flatMap(
            Ref.getAndUpdate(given, (count) => count + 1),
            (index) =>
              index === video.durationInFrames
                ? Effect.fail(
                    encoderError(new WrongFrameCountError({ received: index + 1, expected: video.durationInFrames })),
                  )
                : frame !== startFrame + index
                  ? Effect.fail(
                      encoderError(new UnexpectedFrameError({ expected: startFrame + index, received: frame })),
                    )
                  : drawn !== kept
                    ? Effect.fail(encoderError(new WrongTransparencyError({ output, frame, transparent: drawn })))
                    : Effect.succeed(rgba),
          ),
        ),
        Stream.concat(
          Stream.unwrap(
            Effect.map(Ref.get(given), (received) =>
              received === video.durationInFrames
                ? Stream.empty
                : Stream.fail(encoderError(new WrongFrameCountError({ received, expected: video.durationInFrames }))),
            ),
          ),
        ),
      )
      const timings = yield* encoder.write({
        video,
        output,
        frames: pictures,
        soundtrack: Option.getOrUndefined(sound),
        title,
        encoder: selectedEncoder,
      })
      const end: Sink.End<EncoderTimings> = [timings]
      return end
    }).pipe(Effect.scoped),
  )

/**
 * How `Movie.render` renders: `Movie.sink`'s options and `Movie.frames`' concurrency.
 *
 * @category rendering
 */
export interface RenderOptions extends SinkOptions {
  /** Frames in flight at once; one per core by default. */
  readonly concurrency?: number | undefined
}

/**
 * Renders a prepared composition to a movie, in the format `output`'s extension asks for: its
 * frames, as `Movie.frames` draws them, written by `Movie.sink` with its mixed sound. `scene` and
 * `span` render part of it. Returns how long each stage took.
 *
 * @category rendering
 */
export const render = Effect.fn("Movie.render")(function* <E>(
  prepared: Composition.Prepared<E>,
  options: RenderOptions,
) {
  const { format } = yield* decodeOutput(options.output, options.encoder)
  const parallel = yield* decodeConcurrency(options.concurrency ?? (yield* defaultConcurrency))
  // Stage times add up across concurrent frames, so they can exceed the wall time.
  const stages = yield* Ref.make({ sceneMs: 0, rasterMs: 0 })
  const drawn = frames(prepared, { ...options, concurrency: parallel, transparent: transparent(format) }).pipe(
    Stream.tap(({ sceneMs, rasterMs }) =>
      Ref.update(stages, (sum) => ({ sceneMs: sum.sceneMs + sceneMs, rasterMs: sum.rasterMs + rasterMs })),
    ),
  )
  // The sound is mixed first, into a WAV the encoder lays under the picture: the wall time counts both.
  const [wallTime, timings] = yield* Effect.timed(
    Stream.run(drawn, sink(prepared, options)).pipe(Effect.provideService(FramesInFlight, parallel)),
  )
  return { ...(yield* Ref.get(stages)), wallMs: Duration.toMillis(wallTime), encoder: timings, concurrency: parallel }
})

// Listening: the mix measured as platforms and ears take it.

/**
 * What a voice line and a recording heard as dialogue share: where they play, how far they stand over
 * what's under them, and what a model wrote down of them.
 *
 * @category listening
 */
export interface Audible {
  /** Where it plays, in the frames of what was listened to. */
  readonly startFrame: number
  readonly endFrame: number
  /** Its loudness, and that of everything under it while it speaks, in LUFS. */
  readonly voice: number
  readonly under: number
  /** How far the voice stands over what's under it, in dB: under 6 it's hard to make out. */
  readonly margin: number
  /** What a model that hears wrote down from the finished mix, when one listened. */
  readonly transcript?: string
}

/**
 * A voice line, as the finished mix lets it be heard.
 *
 * @category listening
 */
export interface HeardLine extends Audible {
  readonly _tag: "Line"
  readonly speaker?: string
  /** What it says. */
  readonly text: string
  /** The share of the line's words the model got, from 0 to 1, when one listened. */
  readonly understood?: number
}

/**
 * A recording played as dialogue, footage's sound or a sound with the dialogue role, as the finished
 * mix lets it be heard: measured as a line is. Its words aren't known, so what a model hears of it is
 * written down and not compared.
 *
 * @category listening
 */
export interface HeardRecording extends Audible {
  readonly _tag: "Recording"
  /** The sound's name, or the video's for footage. */
  readonly name: string
}

/**
 * What `listen` hears as dialogue: a voice line or a recording, told apart by `_tag`.
 *
 * @category listening
 */
export type Heard = HeardLine | HeardRecording

/**
 * A composition's sound, measured: the whole mix, every voice line, and what's likely wrong.
 *
 * @category listening
 */
export interface Listening {
  /** Integrated loudness of the mix, in LUFS, as platforms measure it before they turn videos up or down. */
  readonly loudness: number
  /**
   * Its true peak, in dBTP: the loudest point between samples too, as BS.1770 measures it, which an
   * encoder can reach. Over −1, a platform's AAC may clip it.
   */
  readonly truePeak: number
  readonly lines: ReadonlyArray<Heard>
  /** What the film, and each nest, listens to with `Mix.listen`, as their views read it. */
  readonly listened: ReadonlyArray<Listened>
  readonly warnings: ReadonlyArray<Composition.Warning>
}

/**
 * Something a film listens to with `Mix.listen`, as its views read it with `Cut.level` and
 * `Cut.onset`: how loud it runs, for a view to map with `Animation.interpolate`, and the frames its
 * onsets fall in.
 *
 * @category listening
 */
export interface Listened {
  /**
   * The listening's id: `"mix"`, a role, `"voice <key>"`, `"<sound> #<placement>"` or
   * `"<nest> #<placement>"`, then its range, `" 30–150 Hz"`, when it hears one, all led by the
   * nest's name, `"intro: "`, when a nest listens to it.
   */
  readonly id: string
  /** The nest that listens to it, whose own frames `onsets` counts; none for the film. */
  readonly nest?: string
  /**
   * How loud it runs, in dBFS as `Cut.level` reads it: the 10th and the 90th percentile of the
   * levels of all the frames it's heard in, its quiet and its loud, whatever span is listened to:
   * what `Cut.level`'s `relative` reads as 0 and 1, and a range for a view that maps dBFS with
   * `Animation.interpolate`. Silence reads −120, so a view gets that between them too.
   */
  readonly quiet: number
  readonly loud: number
  /** The frames its onsets fall in, as `Cut.onset` finds them, in the frames of what was listened to. */
  readonly onsets: ReadonlyArray<number>
}

/**
 * What `Movie.listen` listens to, a scene's or a span's mix or all of it, as loud as it would be
 * delivered, and who writes down what each line says, such as `Speech.Transcriber`'s `transcribe`.
 *
 * @category listening
 */
export interface ListenOptions extends Selection, Delivery {
  readonly transcribe?:
    | ((sounds: ReadonlyArray<Sound>) => Effect.Effect<ReadonlyArray<string>, SpeechError>)
    | undefined
}

// What the film and its nests listen to: the film's over the frames listened to, a nest's over its own.
const listenedOf = (
  layout: NonNullable<Composition.Prepared<unknown>["layout"]>,
  fps: Moment.FrameRate,
  segment: Span | undefined,
): ReadonlyArray<Listened> => {
  const { sounds, takes, nests } = layout
  const of = (timing: Timing, window: { readonly start: number; readonly end: number }, nest?: string) => {
    const heard = heardOf({ timing, sounds, takes, nests }, fps)
    return timing.listenings.flatMap(({ id }): ReadonlyArray<Listened> => {
      const own = heard[id]
      if (own === undefined) return []
      // The range a view's `relative` reads, over all it hears, whatever span is listened to.
      const { quiet, loud } = own.level
      const onsets = own.onsets.flatMap((onset) => {
        const frame = Moment.toFrame(onset, fps)
        return frame >= window.start && frame < window.end ? [frame - window.start] : []
      })
      return [{ id, ...(nest === undefined ? {} : { nest }), quiet, loud, onsets }]
    })
  }
  const start = segment?.startFrame ?? 0
  const end = segment === undefined ? Number.POSITIVE_INFINITY : start + segment.durationInFrames
  return [
    ...of(layout.timing, { start, end }),
    ...[...layout.nests].flatMap(([name, { timing }]) => of(timing, { start: 0, end: Number.POSITIVE_INFINITY }, name)),
  ]
}

/**
 * Listens to a film's mix, or a scene's, or a span's, as a movie of it would carry it. Measures its
 * loudness, and how far every line stands over the music and sounds under it, from the voices and
 * the rest mixed apart, the music ducked as it is in the mix. With `transcribe`, such as
 * `Speech.Transcriber`'s, a model that hears writes down each line from the finished mix, and
 * `understood` says how much of what the line says came through. A recording played as dialogue is
 * heard too, as a `HeardRecording`, unless it says nothing there. Voices are measured together, so a
 * line said over another voice stands over the music and sounds alone: what the model hears of it
 * is what shows the clash. The warnings say which lines are buried or misheard, and when the mix is
 * far from what platforms play at. What the film listens to with `Mix.listen` is in `listened`: how
 * loud each runs, in dBFS, and where its onsets fall, for a view that reads them to be checked.
 *
 * @category listening
 */
export const listen = Effect.fn("Movie.listen")(function* <E>(
  prepared: Composition.Prepared<E>,
  { scene, span, transcribe, loudness: asked }: ListenOptions = {},
) {
  const delivery = yield* decodeLoudness(asked)
  const segment = yield* select(prepared, { scene, span })
  const { layout } = prepared
  const { clips, strips } = clipsOfPrepared(prepared)
  const listened = layout === undefined ? [] : listenedOf(layout, prepared.video.fps, segment)
  const silent: Listening = {
    loudness: Number.NEGATIVE_INFINITY,
    truePeak: Number.NEGATIVE_INFINITY,
    lines: [],
    listened,
    warnings: [],
  }
  if (layout === undefined || clips.length === 0) return silent
  const { fps } = prepared.video
  const { video, window } = windowOf(prepared, segment)
  const offset = segment?.startFrame ?? 0
  const {
    audio: mix,
    voice,
    under,
    pulled: squeezed,
  } = Soundtrack.mixApart({ clips, strips, video, window, loudness: delivery })
  const weighted = {
    mix: mix.map(Meter.kWeighted),
    voice: voice.map(Meter.kWeighted),
    under: under.map(Meter.kWeighted),
  }

  // Each line, and each recording played as dialogue, from the frame it's heard on, in the frames
  // of what's listened to.
  const within = (startFrame: number, frames: number) => {
    const start = startFrame - offset
    return { start: Math.max(0, start), end: Math.min(video.durationInFrames, start + frames) }
  }
  const spoken = [
    ...linesHeard(layout, fps).map(({ line, startFrame, frames, cut, from, to }) => ({
      line: { text: line.text, speaker: line.speaker, language: line.language, recording: undefined, cut },
      heard: { from, to },
      ...within(startFrame, frames),
    })),
    ...recordingsHeard(layout, fps, { start: offset, end: offset + video.durationInFrames }).map(
      ({ name, startFrame, frames, from, to }) => ({
        line: { text: "", speaker: undefined, language: undefined, recording: name, cut: false },
        heard: { from, to },
        ...within(startFrame, frames),
      }),
    ),
  ].sort((a, b) => a.start - b.start)
  const placed = spoken.filter(({ start, end }) => end > start && start < video.durationInFrames)
  const measured = placed.map(({ line, heard, start, end }) => {
    const { voice: loud, under: quiet } = Meter.over(
      weighted.voice,
      weighted.under,
      Rate.firstSample(start, sampleRate, fps),
      Rate.firstSample(end, sampleRate, fps),
    )
    return {
      line,
      heard,
      start,
      end,
      voice: loud,
      under: quiet,
      // Too quiet to measure at all, it can't be made out; nothing under it is as clear as it gets.
      margin: !Number.isFinite(loud)
        ? Number.NEGATIVE_INFINITY
        : Number.isFinite(quiet)
          ? loud - quiet
          : Number.POSITIVE_INFINITY,
    }
  })

  // What a model makes of each line, from the finished mix, a little round its edges.
  const sounds = measured.map(({ line, start, end }): Sound => {
    const from = Math.max(0, Rate.firstSample(start, sampleRate, fps) - Math.round(sampleRate * 0.25))
    const to = Math.min(mix[0]?.length ?? 0, Rate.firstSample(end, sampleRate, fps) + Math.round(sampleRate * 0.35))
    const left = mix[0] ?? new Float32Array(0)
    const right = mix[1] ?? left
    const samples = Float32Array.from(
      { length: Math.max(0, to - from) },
      (_, index) => ((left[from + index] ?? 0) + (right[from + index] ?? 0)) / 2,
    )
    return { samples, sampleRate, language: line.language }
  })
  const transcripts = transcribe === undefined ? undefined : yield* transcribe(sounds)
  // How each language the lines speak says numbers, loaded once a language.
  const languages = transcripts === undefined ? [] : [...new Set(measured.map(({ line }) => line.language))]
  const spellers = new Map(
    yield* Effect.forEach(languages, (language) =>
      Effect.map(Words.speller(language), (speller) => [language, speller] as const),
    ),
  )

  const lines = measured.map(({ line, start, end, voice: loud, under: quiet, margin }, index): Heard => {
    const transcript = transcripts?.[index]
    const audible = { startFrame: start, endFrame: end, voice: loud, under: quiet, margin }
    return line.recording === undefined
      ? {
          _tag: "Line",
          ...audible,
          ...(line.speaker === undefined || line.speaker.length === 0 ? {} : { speaker: line.speaker }),
          text: line.text,
          ...(transcript === undefined
            ? {}
            : {
                transcript,
                understood: Words.understood(line.text, transcript, spellers.get(line.language), line.language),
              }),
        }
      : { _tag: "Recording", ...audible, name: line.recording, ...(transcript === undefined ? {} : { transcript }) }
  })
  // A line stopped before its end, or said over another line, is heard so on purpose: what a model
  // writes down of it can't be held against its text. Said over a recording, it's heard as the mix
  // carries it. Lines said back to back share a frame, so this goes by their exact times.
  const unclear = measured.map(
    ({ line, heard }, index) =>
      !line.cut &&
      !measured.some(
        (other, at) =>
          at !== index &&
          other.line.recording === undefined &&
          other.heard.from < heard.to &&
          heard.from < other.heard.to,
      ),
  )
  const loudness = Meter.integrated(weighted.mix)
  const warnings: Array<Composition.Warning> = []
  const who = (line: Heard) =>
    line._tag === "Line"
      ? `${line.speaker === undefined ? "" : `${line.speaker} `}("${line.text.split("\n")[0] ?? line.text}")`
      : `The recording "${line.name}"`
  // A line already playing when what was listened to starts is warned about on its first frame.
  const onFrame = (line: Heard) => Composition.FrameIndex.make(Math.max(0, line.startFrame))
  for (const [index, line] of lines.entries()) {
    if (line.margin < clearMargin) {
      warnings.push({
        frame: onFrame(line),
        message: Number.isFinite(line.margin)
          ? `${who(line)} stands only ${line.margin.toFixed(1)} dB over what plays under it: it may be hard to make out`
          : `${who(line)} is too quiet in the mix to be heard: turn it up`,
      })
    }
    if (line._tag === "Line" && line.understood !== undefined && line.understood < 0.75 && unclear[index] === true) {
      // Over a clear mix, what's misheard is how the voice says it, not what plays under it.
      const why = line.margin >= clearMargin ? ", over a clear mix: the voice itself may say it unclearly" : ""
      warnings.push({ frame: onFrame(line), message: `${who(line)} is heard as "${line.transcript ?? ""}"${why}` })
    }
  }
  if (delivery === undefined && Number.isFinite(loudness) && Math.abs(loudness - platformLoudness) > 4) {
    warnings.push({
      frame: Composition.FrameIndex.make(0),
      message:
        `The mix is ${loudness.toFixed(1)} LUFS; platforms play videos at about ${platformLoudness}, ` +
        (loudness > platformLoudness ? "so they'll turn it down" : "so it will sound quiet next to others") +
        `: deliver it with loudness ${platformLoudness} (corte render --loudness ${platformLoudness}), and listen with it too`,
    })
  }
  // Turned up no further than its peaks let it be, the mix stays short of where it's delivered. Over
  // a scene or a span, the film's gain plays it as loud as it is in the film, so only the whole is held to it.
  if (delivery !== undefined && segment === undefined && Number.isFinite(loudness) && delivery - loudness > 0.5) {
    warnings.push({
      frame: Composition.FrameIndex.make(0),
      message: `Delivered at ${delivery} LUFS, the mix reaches only ${loudness.toFixed(1)}: any louder and the limiter would pull its peaks down more than ${Meter.squashing} dB. Turn the loudest sounds down`,
    })
  }
  const truePeak = Meter.truePeak(mix)
  // How far the limiter pulls what's listened to down at most, its release from a peak before it
  // included, to the 0.1 dB it's said in: as far as a delivery turns a mix up, and no further, isn't
  // worth a word.
  const pulled = Math.round(10 * squeezed) / 10
  if (pulled > Meter.squashing) {
    warnings.push({
      frame: Composition.FrameIndex.make(0),
      message: `The limiter pulls the mix's peaks down ${pulled.toFixed(1)} dB: it may sound squashed. Turn the loudest sounds down`,
    })
  }
  if (truePeak > -1) {
    warnings.push({
      frame: Composition.FrameIndex.make(0),
      message: `The mix's true peak is ${truePeak.toFixed(1)} dBTP, over −1: an encoder may clip it. Turn the loudest sounds down`,
    })
  }
  return {
    loudness,
    truePeak,
    lines,
    listened,
    warnings: warnings.sort((a, b) => a.frame - b.frame),
  } satisfies Listening
}, Effect.scoped)
