import { expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, FileSystem, Path, Schema, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { stereoPcm16 } from "./fixtures/wav.ts"
import { Movie } from "corte-video"
import { services } from "./support.ts"

const video = { width: 64, height: 32, fps: 2, durationInFrames: 3 }
const rgba = new Uint8Array(video.width * video.height * 4).fill(255)

const probe = Schema.fromJsonString(
  Schema.Struct({
    streams: Schema.NonEmptyArray(
      Schema.Struct({
        codec_name: Schema.String,
        width: Schema.Int,
        height: Schema.Int,
        pix_fmt: Schema.String,
        r_frame_rate: Schema.String,
        nb_read_frames: Schema.String,
      }),
    ),
  }),
)

it.effect("rejects an explicit H.264 encoder for a non-MP4 output before reading frames", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      Movie.write({ video, output: "video.MOV", encoder: "libx264", frames: Stream.die("unexpected frame read") }),
    )
    expect(error).toMatchObject({
      _tag: "EncoderError",
      reason: { _tag: "EncoderRequiresMp4Error", encoder: "libx264", output: "video.MOV" },
    })
  }).pipe(Effect.provide(services)),
)

it.live("writes a complete H.264 MP4 from a stream of RGBA frames", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped()
    const output = path.join(directory, "video.mp4")
    yield* Movie.write({ video, output, frames: Stream.make(rgba, rgba, rgba) })

    const processes = yield* ChildProcessSpawner.ChildProcessSpawner
    const metadata = yield* processes.string(
      ChildProcess.make("ffprobe", [
        "-v",
        "error",
        "-count_frames",
        "-show_entries",
        "stream=codec_name,width,height,pix_fmt,r_frame_rate,nb_read_frames",
        "-of",
        "json",
        output,
      ]),
    )
    const { streams } = yield* Schema.decodeEffect(probe)(metadata)
    expect(streams).toEqual([
      { codec_name: "h264", width: 64, height: 32, pix_fmt: "yuv420p", r_frame_rate: "2/1", nb_read_frames: "3" },
    ])
    expect(yield* fs.readDirectory(directory)).toEqual(["video.mp4"])
  }).pipe(Effect.provide(services)),
)

const colour = Schema.fromJsonString(
  Schema.Struct({
    streams: Schema.Tuple([
      Schema.Struct({
        color_range: Schema.optionalKey(Schema.String),
        color_space: Schema.String,
        color_primaries: Schema.String,
        color_transfer: Schema.String,
      }),
    ]),
  }),
)

it.live.each(["mp4", "webm", "mov"])(
  "converts with BT.709's matrix and marks a %s as sRGB, so players show the colours drawn",
  (format) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const processes = yield* ChildProcessSpawner.ChildProcessSpawner
      const directory = yield* fs.makeTempDirectoryScoped()
      const output = path.join(directory, `colours.${format}`)
      // Red on the left half, mid grey on the right.
      const frame = new Uint8Array(video.width * video.height * 4)
      for (let i = 0; i < frame.length; i += 4) {
        frame.set((i / 4) % video.width < video.width / 2 ? [255, 0, 0, 255] : [128, 128, 128, 255], i)
      }
      yield* Movie.write({ video, output, frames: Stream.make(frame, frame, frame) })

      const tags = yield* processes.string(
        ChildProcess.make("ffprobe", [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=color_range,color_space,color_primaries,color_transfer",
          "-of",
          "json",
          output,
        ]),
      )
      const [{ color_range, ...marked }] = (yield* Schema.decodeEffect(colour)(tags)).streams
      // The sRGB curve, not BT.709's: Apple's players lifted a mid grey of 128 to 138 under BT.709's.
      expect(marked).toEqual({ color_space: "bt709", color_primaries: "bt709", color_transfer: "iec61966-2-1" })
      // ProRes is always the limited range, and older FFmpeg doesn't report it from a MOV.
      if (format !== "mov" || color_range !== undefined) expect(color_range).toBe("tv")
      // Read with BT.709's matrix whatever the file says: with BT.601's, red came back as (255, 24, 0).
      const decoded = path.join(directory, "colours.rgb")
      const read = processes.exitCode(
        ChildProcess.make("ffmpeg", [
          "-v",
          "error",
          "-i",
          output,
          "-frames:v",
          "1",
          "-vf",
          "scale=in_color_matrix=bt709:in_range=tv",
          "-pix_fmt",
          "rgb24",
          "-f",
          "rawvideo",
          decoded,
        ]),
      )
      expect(yield* read).toBe(0)
      const rgb = yield* fs.readFile(decoded)
      const at = (x: number) => [...rgb.subarray((16 * video.width + x) * 3, (16 * video.width + x) * 3 + 3)]
      const off = (got: ReadonlyArray<number>, want: ReadonlyArray<number>) =>
        got.reduce((sum, value, i) => sum + Math.abs(value - (want[i] ?? 0)), 0)
      expect(off(at(8), [255, 0, 0])).toBeLessThanOrEqual(4)
      expect(off(at(56), [128, 128, 128])).toBeLessThanOrEqual(4)
    }).pipe(Effect.provide(services)),
)

it.live("preserves the previous output and removes staging on frame failure", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped()
    const output = path.join(directory, "video.mp4")
    yield* fs.writeFileString(output, "previous output")
    const frames = Stream.concat(Stream.make(rgba), Stream.fail(new Error("frame evaluation failed")))

    const error = yield* Effect.flip(Movie.write({ video, output, frames }))
    expect(error.message).toContain("frame evaluation failed")
    expect(yield* fs.readFileString(output)).toBe("previous output")
    expect(yield* fs.readDirectory(directory)).toEqual(["video.mp4"])
  }).pipe(Effect.provide(services)),
)

it.live("cancels FFmpeg and discards the movie it staged on interruption", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped()
    const soundtrack = path.join(yield* fs.makeTempDirectoryScoped(), "soundtrack.wav")
    yield* fs.writeFile(soundtrack, stereoPcm16(48_000, 48_000).bytes)
    const output = path.join(directory, "video.mp4")
    yield* fs.writeFileString(output, "previous output")
    const started = yield* Deferred.make<void>()
    const stalled = Stream.fromEffect(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)))
    const frames = Stream.concat(Stream.make(rgba), stalled)
    const encoding = yield* Effect.forkScoped(Movie.write({ video, output, frames, soundtrack }))
    yield* Deferred.await(started)

    yield* Fiber.interrupt(encoding)
    expect(yield* fs.readDirectory(directory)).toEqual(["video.mp4"])
    expect(yield* fs.readFileString(output)).toBe("previous output")
  }).pipe(Effect.provide(services)),
)

const hardwareEncoders = Movie.H264Encoder.literals.filter((encoder) => encoder !== "libx264")

it.live.each(hardwareEncoders)("encodes MP4 with %s and BT.709 color accuracy on compatible hardware", (encoder) =>
  Effect.gen(function* () {
    const processes = yield* ChildProcessSpawner.ChildProcessSpawner
    // A compiled encoder may lack a usable device or driver. Try FFmpeg directly so a regression
    // in Movie.write's own flags still fails the test on supported hardware.
    const available = yield* processes
      .exitCode(
        ChildProcess.make(
          "ffmpeg",
          [
            "-nostdin",
            "-f",
            "lavfi",
            "-i",
            "color=size=320x180:rate=30",
            "-frames:v",
            "1",
            "-c:v",
            encoder,
            "-b:v",
            "300k",
            "-f",
            "null",
            "-",
          ],
          { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
        ),
      )
      .pipe(
        Effect.map((code) => code === 0),
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => false),
      )
    if (!available) return
    const fs = yield* FileSystem.FileSystem

    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped()
    const output = path.join(directory, `${encoder}.mp4`)
    // NVENC requires frame dimensions above hardware minimum (e.g. 145x49); use 320x180.
    const nvVideo = { width: 320, height: 180, fps: 30, durationInFrames: 6 }
    const frame = new Uint8Array(nvVideo.width * nvVideo.height * 4)
    for (let i = 0; i < frame.length; i += 4) {
      frame.set((i / 4) % nvVideo.width < nvVideo.width / 2 ? [255, 0, 0, 255] : [128, 128, 128, 255], i)
    }
    yield* Movie.write({
      video: nvVideo,
      output,
      encoder,
      frames: Stream.fromIterable(Array.from({ length: nvVideo.durationInFrames }, () => frame)),
    })

    const tags = yield* processes.string(
      ChildProcess.make("ffprobe", [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "stream=color_range,color_space,color_primaries,color_transfer",
        "-of",
        "json",
        output,
      ]),
    )
    const [{ color_range: _, ...marked }] = (yield* Schema.decodeEffect(colour)(tags)).streams
    expect(marked).toEqual({ color_space: "bt709", color_primaries: "bt709", color_transfer: "iec61966-2-1" })

    const decoded = path.join(directory, "nvenc.rgb")
    const read = processes.exitCode(
      ChildProcess.make("ffmpeg", [
        "-v",
        "error",
        "-i",
        output,
        "-frames:v",
        "1",
        "-vf",
        "scale=in_color_matrix=bt709:in_range=tv",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        decoded,
      ]),
    )
    expect(yield* read).toBe(0)
    const rgb = yield* fs.readFile(decoded)
    const at = (x: number) => [...rgb.subarray((90 * nvVideo.width + x) * 3, (90 * nvVideo.width + x) * 3 + 3)]
    const off = (got: ReadonlyArray<number>, want: ReadonlyArray<number>) =>
      got.reduce((sum, value, i) => sum + Math.abs(value - (want[i] ?? 0)), 0)
    expect(off(at(40), [255, 0, 0])).toBeLessThanOrEqual(4)
    expect(off(at(280), [128, 128, 128])).toBeLessThanOrEqual(4)
  }).pipe(Effect.provide(services)),
)
