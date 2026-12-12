---
title: Rendering
summary: The CLI, the live preview, movie formats, Skia, and rendering from your own Effect program.
order: 7
---

## The command line

| Command | Does |
|---|---|
| `corte new <directory>` | Creates a project in a new directory and installs its dependencies and the `corte` skill, ready to preview: one animated shot, or with `--template film` a film of four shots on a tempo map, with a narrator, a score on the beat, captions and an animatic |
| `corte preview` | Serves a live preview that redraws when you save |
| `corte render` | Renders the film, or one `--scene`, to MP4, MOV, WebM or GIF, or its sound alone to WAV |
| `corte frame` | Renders one frame to PNG, or with `--focus Hand` the part round a view, wherever it moved, scaled up; `--json` says where each view landed, and `--measure` what the frame takes to build and draw alone, and its parts. The output's extension picks the format: `.png`, `.jpg` or `.webp`, with `--quality` for the last two |
| `corte strip` | Lays chosen `--frames` out as one contact sheet, a PNG, JPEG or WebP by its extension |
| `corte timeline` | Lists shots, sounds and lines with their frames, and warns of likely mistakes |
| `corte inspect` | Prints the scene IR of one frame |
| `corte snapshot` | `save` approves frames, kept by their shot and their frame in it; `check` draws only those and says which changed, with a picture of each change, and which are missing; `forget` drops a cut shot's |
| `corte motion` | Follows `--view Ball` over a run of frames: its path, speed, entrances, exits and jumps, a cut told apart from a jump; `--output` draws the paths over a frame |
| `corte find` | Finds what is where, and when, in a video or a picture: where `--text` shows and when a `--region` changes, at the frames' own times; through a film, `--footage Screen`, on the frames that show it, checked as they're drawn, so what the film draws over it hides it |
| `corte check` | Builds every frame, or one `--scene` or `--range`, without drawing it, and reports what's wrong (see below) |
| `corte captions` | Writes the captions as SRT or VTT |
| `corte listen` | Measures the mix: loudness, how far each voice stands over the music, and what a speech recognizer hears |
| `corte rhythm` | Reads a film's pacing from its render: shot lengths, how much the picture moves, the cuts and hits against the film's beats and the sound's onsets, loudness and intensity second by second, and flags for still or black stretches, silences, drops, clipping, flashing, jumps, soft and off-beat cuts; `--output` draws it |
| `corte generate image` | Asks an image generator for a picture, cut to the size you need and credited |
| `corte doctor` | Says what this machine can do with corte, and how to install what's missing |
| `corte install` | Downloads speech models (`speech`), the speech recognizer (`hearing`), the text readers `corte find --text` uses (`reading`, the accurate one or the fast one), or adds corte's skill for coding agents (`skill`) |

Every command takes `--json` and then prints one JSON object on stdout: `ok` and what it made, or `ok: false` with a `code`, a `message` and, when there is one, `next`, a command that fixes the problem. Progress goes to stderr. That's how an agent or a script reads corte's output.

Positions take a frame (`--at 45`), seconds (`--at 1.5s`) or a timecode (`--at 00:00:01:15`). `--range 4s:16s` renders part of a film, and `--silent` leaves the sound out. `--loudness -14` delivers the sound at that integrated loudness, in LUFS: −14 as video platforms play it, −16 for podcasts, −23 for broadcast. The whole mix is turned by one gain before its limiter, measured over the whole film, so a `--scene` sounds as it does in the film; it's turned up no further than where the limiter would pull the peaks down more than 3 dB, and `corte listen --loudness -14` says how far short that leaves it. `--nest <name>` works on one of the film's nests on its own.

### corte check

`check` lays out every frame, or one `--scene` or `--range`, without drawing it, and exits with an error if it finds:

- a font, image, video or source a frame uses that the assets don't declare;
- a frame that fails;
- text that doesn't fit its box, even at its smallest size.

It also warns of what a group places past its box or holds past its room, of text that `maxLines` cut, of settings that have no say where they are, of footage that's heard and never drawn, or drawn on after its sound was stopped, of text that sits past the frame's edge, characters the font has no glyph for, and SVG text in a font the film doesn't declare. `--safe-area` checks margins too: `0.05` on every side, or `0.15,0.18,0.35,0.11` (top, right, bottom, left) for what TikTok, Reels and Shorts cover at 9:16. Each finding has a stable `code`, its node, its frames and its box.

### Faster renders

`render` draws one frame per core at a time; `--concurrency` changes that. The output is the same either way.

Each render says where its time went. At a terminal, its card has a row for each shot, with how fast its frames came, a bar of what one cost to build (magenta) and to rasterize (cyan) and how many cores it kept busy, then the slowest frames, the CPU and the memory. Under `--json`, `scenes` gives each shot's `frames`, `fps`, `sceneMsPerFrame` and `rasterMsPerFrame`, `coresBusy` and `rssMiB`, and `slowestFrames` the costliest frames, each with its `frame` and `scene`, for `corte frame --at` to look at; `cpuSeconds`, `coresBusy` of `cores` and `peakRssMiB` describe the whole render:

```json
{
  "cpuSeconds": 73.398,
  "cores": 18,
  "coresBusy": 1.1,
  "peakRssMiB": 1797.5,
  "scenes": [
    { "name": "Fractal", "startFrame": 2733, "frames": 90, "seconds": 61.419, "fps": 1.47, "sceneSeconds": 0.116, "rasterSeconds": 188.084, "sceneMsPerFrame": 1.3, "rasterMsPerFrame": 2089.8, "cpuSeconds": 67.389, "coresBusy": 1.1, "rssMiB": 1765 }
  ],
  "slowestFrames": [{ "frame": 2812, "scene": "Fractal", "sceneMs": 1.2, "rasterMs": 3894.1 }]
}
```

Each shot's `parts` say what drawing a frame was made of, in milliseconds a frame: each `source` by name (3D and shaders included), a layer's `filters`, `footage` decoded, the `svg` written for the rasterizer and the `raster` itself. `parts` and `prepareParts` at the top add up the render's and what preparing was made of (modules, fonts, videos, sounds, sources made ready, the timeline, voices). Each of the slowest frames has its `parts` too, and its `contents`: what it draws, counted, from nodes to blurs, masks, layers and sources.

Each scene also says what its frames weigh in the written file, `bitrateKbps` and `bytes`, read back with ffprobe (not for a WebM, whose alpha ffprobe can't weigh): grain, noise and fast detail take many more bits than a still title, so when the file is too big, or a platform's bitrate cap would blur it, it names the shot to calm.

Once the frames are drawn, the slowest shot's slowest frame is drawn again alone, warm, and `slowestFrameAlone` says what it takes without the wait of a render. `findings` says what the measures show, each with a `code`, a `message` and the command to run `next`: a shot that waits on one thread (`one_thread`, with the command that renders it in processes), the slowest frame alone (`slow_frame`), memory that keeps growing (`memory_grows`) and a long prepare (`preparing`). `corte frame --at 2811 --measure` measures one frame the same way, to compare it before and after a change.

A frame's costs are how long each part took it, waiting included while other frames are in flight, so they add up to more than the render took; compare them with each other. A slow shot with about one core busy waits on one thread, such as a pixel source drawn in TypeScript, which `--processes` speeds up. With `--processes`, a shot's `fps` and `coresBusy` are one process's, and the totals are the processes' added up.

A pixel source given `draw` that takes a while is drawn on threads of its own, one for each frame drawn at once; `--json` counts its frames there in `sourcesOnThreads`. Views, and sources given `prepare`, run on one thread per process. When they're the bottleneck, `--processes 4` splits the frames among four processes and joins the parts without re-encoding. A GIF always renders in one process, since its palette comes from every frame.

```sh
corte render Film.ts --output film.mp4 --processes 4
```

### Rendering a revision

A film is revised more often than it's written: the music lowered, a title changed, a shot cut shorter. `--incremental` keeps in corte's cache the frames a render draws and the stretches of movie it encodes. The next `--incremental` render joins every stretch whose frames are all the same as a kept one's as it was encoded, reads back the other frames it has, and draws and encodes only the rest.

```sh
corte render Film.ts --output film-v2.mp4 --incremental --json
```

A frame is the same when what it's drawn from is: its Scene IR, the bytes of the images it shows and of the fonts its text is set in, its size, its background and the version of corte that draws it. Not its frame number, so the frames of a shot moved later by an edit before it are reused too, nor an asset's path, so a font or a picture replaced under the same name draws its frames again. A transition's frames hold both shots, and draw again when either changes. The sound is mixed again every time, so a change to the mix alone reuses every frame.

What a frame draws from code, a source of pixels or 3D, and the video frames it shows, aren't in its key. As a frame is drawn, each source's pixels and each video frame are kept with it, as digests; before it's reused, they're asked for again, a fraction of drawing the frame, and it's reused only if each gives the same. A source whose code changed under the same name and params draws its frames again, and so does a video file replaced under its name. A source must be a pure function of its params, as `Pixels.source` asks; one that draws from inputs, such as a scene on a screen in 3D, draws its frames every time.

The movie is cut into stretches of one to six seconds, at each shot's start and where its frames' keys say, so that frames an edit moves keep their stretches; each stretch starts on a keyframe of its own, and is joined to the others without encoding it again, as `--processes` joins its parts. The frames are the ones a clean render draws, encoded the same way, though the file isn't a plain render's byte for byte. A GIF, whose palette comes from all its frames, and each part of a render in `--processes` reuse frames only.

`incremental` in `--json` counts the frames reused (`rasterizationsAvoided`), in stretches joined as kept (`segments.framesReused`) or read back (`hits`), and those drawn (`misses`), of them the ones whose sources or videos gave otherwise (`changed`) and the ones not kept because a source drew from inputs (`unkept`); and says how big the cache is. It keeps 8 GiB of frames and 2 GiB of stretches, dropping those read longest ago; `CORTE_CACHE` moves it. An entry that can't be read, or doesn't check out, is made again. A first `--incremental` render costs about a tenth more than a plain one, writing what the next reuses: the 86 seconds of the Cuadro example, 3D, video and grain, render in 124 s, again unchanged in 9 s, and with one subtitle changed in 10 s.

## Preview

```sh
corte preview Trailer.ts --port 3210
```

The page shows the picture, a scrubber and the shots, and plays the sound in sync. Space plays and pauses; the arrow keys step a frame, or a second with shift. Frames come from the same rasterizer as the export. Save the film or anything it imports and the page redraws; if it fails to load, the page shows the error until you fix it.

## Formats

The output's extension picks the format:

| Extension | Video | Sound | Transparency |
|---|---|---|---|
| `.mp4` | H.264 | AAC | No, drawn over black |
| `.mov` | ProRes 4444 | AAC | Yes |
| `.webm` | VP9 | Opus | Yes |
| `.gif` | GIF, one palette for all frames | None | No |

Use MOV or WebM for overlays and lower thirds you'll place in an editor. MP4, MOV and WebM are tagged as BT.709, so players and editors show the colors the film drew.

## Skia

Every frame is drawn by Skia, on the CPU, through its native addon, which comes in a package for each platform (macOS, Linux with glibc and Windows, on x64 and ARM64). It decodes images and video frames once instead of every frame, and draws several frames at once on worker threads. `corte doctor` says whether it loads on this machine.

## Hardware encoding for MP4

`corte render` encodes MP4 with `libx264` by default. Run `corte doctor` to see which encoders can write an MP4 on this machine. Its JSON answer lists their names in `can.mp4Encoders`. If `can.render` is true and the list has only hardware encoders, pass one of those names explicitly.

```sh
corte render Film.ts --output film.mp4 --encoder h264_nvenc
```

Use `h264_nvenc` on a machine with NVIDIA NVENC or `h264_videotoolbox` on macOS. The `--encoder` flag requires an `.mp4` output. `Movie.write`, `Movie.sink` and `Movie.render` take the same names in their `encoder` option. Drawing still uses the raster device you selected.

## From your own program

`Composition.prepare` loads a film's assets and lays it out. `Movie.render` renders a prepared film, with a `Rasterizer` (`Skia.layer`) and an `Encoder` (`Movie.Encoder.layer`):

```ts
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { Composition, Film, Movie, Skia, Video } from "corte-video"

const Title = Video.view({
  name: "Title",
  view: (h) =>
    h.label.geometry({ align: "center" }).style({ fontSize: 96, fill: "#FFFFFF" }).children("Hola"),
})

const film = Film.composition({
  video: { width: 1280, height: 720, fps: 30 },
  timeline: () => Film.shot(Title, Effect.void, { length: "2 seconds" }),
})

const program = Effect.gen(function* () {
  const prepared = yield* Composition.prepare(film)
  yield* Movie.render(prepared, { output: "title.mp4" })
}).pipe(
  Effect.scoped,
  Effect.provide([Skia.layer, Movie.Encoder.layer]),
  Effect.provide([BunServices.layer, FetchHttpClient.layer]),
)

BunRuntime.runMain(program)
```

A film with a shader or a 3D world also needs `Pixels.Gpu.layer`, which opens the GPU only when a source first asks for it. A film with voices needs `Speech.layer()`.

`Movie.render` is `Movie.frames`, a `Stream` of drawn frames, run into `Movie.sink`, which encodes them with the sound. Split them to watch or change frames on the way, for example for a progress bar:

```ts
import { Console, Effect, Stream } from "effect"
import { Composition, Movie } from "corte-video"

export const render = <E>(prepared: Composition.Prepared<E>) =>
  Movie.frames(prepared).pipe(
    Stream.tap(({ frame }) => Console.log(`Frame ${frame + 1}`)),
    Stream.run(Movie.sink(prepared, { output: "trailer.mp4" })),
  )
```

For one frame, ask the `Rasterizer` for a canvas and draw the scene at that frame:

```ts
import { Effect } from "effect"
import { Composition, Rasterizer } from "corte-video"

export const png = Effect.fn(function* <E>(prepared: Composition.Prepared<E>, frame: number) {
  const rasterizer = yield* Rasterizer.Rasterizer
  const canvas = yield* rasterizer.prepare(prepared.assets)
  return yield* canvas.png(yield* prepared.sceneAt(Composition.FrameIndex.make(frame)))
})
```

- `Movie.soundtrack` writes the mixed sound alone, as a WAV, as `corte render --output mix.wav` does.
- `Movie.join` joins parts rendered separately without re-encoding them, with a soundtrack under them. It's what `--processes` does.
- `Movie.listen` is `corte listen` from a program.

Every module is a namespace of `corte-video` and also its own entry point: `import { Movie } from "corte-video"` and `import * as Movie from "corte-video/Movie"` are the same module.

## Errors

Errors keep their tags and carry a `reason` you can match with `Effect.catchReason`. A frame out of range is a `FrameError` with a `FrameOutOfRangeError` reason; an FFmpeg failure is an `EncoderError` with a `FfmpegFailedError` reason and the end of FFmpeg's log. A printed error shows the whole chain of reasons, down to the file that was missing. With `--json`, the command reports the reason too.
