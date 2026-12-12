import * as Schema from "effect/Schema"
import * as Scene from "@corte/core/Scene"
import * as Measure from "../measure.ts"
import * as Moving from "../reading/motion.ts"

// What a command shows, as data: the card it leaves and what the footer shows while it works.
// Commands and the main thread need only these; the worker draws them, so OpenTUI and Effect UI
// load in the worker alone.

/** A file a command wrote: as a person reads it, as a link a terminal opens, and how big it is. */
export const Written = Schema.Struct({ shown: Schema.String, url: Schema.String, size: Schema.optional(Schema.Finite) })

/** A PNG and its size in pixels. */
export const Png = Schema.Struct({ png: Schema.Uint8Array, width: Schema.Int, height: Schema.Int })

/** Something that spans frames: a shot, an overlay, a sound or a line. */
export const Span = Schema.Struct({ startFrame: Schema.Int, endFrame: Schema.Int, label: Schema.String })
export type Span = typeof Span.Type

export const Warning = Schema.Struct({ frame: Schema.Int, message: Schema.String })

/**
 * A level in decibels, infinite where silence makes it so: a silent mix is `"-Infinity"`, a voice too
 * quiet to measure stands `"-Infinity"` over what's under it, and one with nothing under it `"Infinity"`.
 */
export const Decibels = Schema.Union([Schema.Finite, Schema.Literals(["-Infinity", "Infinity"])])
export type Decibels = typeof Decibels.Type

/** A frame's pixels, RGBA. */
export const Picture = Schema.Struct({
  width: Schema.Int,
  height: Schema.Int,
  rgba: Schema.Uint8Array,
  transparent: Schema.Boolean,
})

/** A spinner and what it's for. */
export const Spinning = Schema.TaggedStruct("Spinning", { label: Schema.String, startedAt: Schema.Finite })

/** A bar through `total` steps. */
export const Progress = Schema.TaggedStruct("Progress", {
  label: Schema.String,
  startedAt: Schema.Finite,
  done: Schema.Int,
  total: Schema.Int,
})

/** A render as it stood at `at`. */
export const Rendering = Schema.TaggedStruct("Rendering", {
  file: Schema.String,
  scene: Schema.optional(Schema.String),
  width: Schema.Int,
  height: Schema.Int,
  fps: Schema.Finite,
  /** How the frames are drawn: how many at once, and in how many processes. */
  how: Schema.String,
  /** The composition's frame the first one drawn is. */
  offset: Schema.Int,
  count: Schema.Int,
  shots: Schema.Array(Schema.Struct({ name: Schema.String, from: Schema.Int, to: Schema.Int })),
  /** Each process drawing a share of the frames: which, how many it has drawn, the last and its picture. */
  lanes: Schema.Array(
    Schema.Struct({
      from: Schema.Int,
      to: Schema.Int,
      done: Schema.Int,
      head: Schema.Int,
      picture: Schema.optional(Picture),
    }),
  ),
  /** Each frame's average colour, `-1` until it's drawn. */
  colors: Schema.Array(Schema.Int),
  startedAt: Schema.Finite,
  at: Schema.Finite,
  /** Frames a second at `at`, and as it went, for the sparkline. */
  speed: Schema.Finite,
  speeds: Schema.Array(Schema.Finite),
  sceneMs: Schema.Finite,
  rasterMs: Schema.Finite,
  /** What it's doing once the frames are drawn: FFmpeg finishing, the parts being joined. */
  phase: Schema.optional(Schema.String),
  memory: Schema.Finite,
})

/** What the footer shows. */
export const Shows = Schema.Union([Spinning, Progress, Rendering])
export type Shows = typeof Shows.Type
export type Rendering = typeof Rendering.Type

/** `corte frame`: the frame, where it is, the file, and what the file couldn't keep. */
export const Frame = Schema.TaggedStruct("Frame", {
  file: Schema.String,
  picture: Schema.optional(Png),
  frame: Schema.Int,
  fps: Schema.Finite,
  width: Schema.Int,
  height: Schema.Int,
  shot: Schema.optional(Schema.String),
  written: Written,
  warnings: Schema.Array(Schema.String),
  /** With `--measure`: what building and drawing it took, warm, and what drawing it was made of. */
  measure: Schema.optional(
    Schema.Struct({
      sceneMs: Schema.Finite,
      rasterMs: Schema.Finite,
      parts: Schema.Array(Measure.Part),
      runs: Schema.Int,
    }),
  ),
})
export type Frame = typeof Frame.Type

/** `corte strip`: the contact sheet, the file, and what the file couldn't keep. */
export const Strip = Schema.TaggedStruct("Strip", {
  file: Schema.String,
  picture: Schema.optional(Png),
  written: Written,
  warnings: Schema.Array(Schema.String),
})

/** `corte timeline`: the shots, the overlays, each role's sounds and lines, and the silences between lines, by frame. */
export const Timeline = Schema.TaggedStruct("Timeline", {
  file: Schema.String,
  frames: Schema.Int,
  fps: Schema.Finite,
  shots: Schema.Array(Span),
  overlays: Schema.Array(Span),
  tracks: Schema.Array(Schema.Struct({ role: Schema.String, clips: Schema.Array(Span) })),
  silences: Schema.Array(Span),
  nests: Schema.Array(Schema.String),
  warnings: Schema.Array(Warning),
})
export type Timeline = typeof Timeline.Type

/** `corte inspect`: a frame's scene, and what doesn't fit. */
export const Inspect = Schema.TaggedStruct("Inspect", {
  file: Schema.String,
  frame: Schema.Int,
  fps: Schema.Finite,
  width: Schema.Int,
  height: Schema.Int,
  version: Schema.Int,
  root: Scene.Node,
  unfit: Schema.Array(Schema.String),
})

/** `corte motion`: the frames looked at, the cuts between them, and how each view asked about moved. */
export const Motion = Schema.TaggedStruct("Motion", {
  file: Schema.String,
  fps: Schema.Finite,
  frames: Moving.Coverage,
  cuts: Schema.Array(Moving.Cut),
  views: Schema.Array(Moving.Motion),
  picture: Schema.optional(Png),
  written: Schema.optional(Written),
  warnings: Schema.Array(Schema.String),
})
export type Motion = typeof Motion.Type

/** `corte snapshot`: each approved frame saved, checked or forgotten, marked, and what it adds up to. */
export const Snapshot = Schema.TaggedStruct("Snapshot", {
  file: Schema.String,
  command: Schema.String,
  rows: Schema.Array(Schema.Struct({ mark: Schema.Literals(["done", "wrong", "warn"]), text: Schema.String })),
  summary: Schema.String,
  picture: Schema.optional(Png),
  written: Schema.optional(Written),
})

/** `corte find`: what the file is, then each change or place a text shows, and what to know. */
export const Find = Schema.TaggedStruct("Find", {
  file: Schema.String,
  facts: Schema.String,
  rows: Schema.Array(Schema.Struct({ mark: Schema.Literals(["done", "warn"]), text: Schema.String })),
})

/** `corte rhythm`: what the render is, the summary, a digit a second for each measure, the flags, the picture. */
export const Rhythm = Schema.TaggedStruct("Rhythm", {
  file: Schema.String,
  facts: Schema.String,
  summary: Schema.Array(Schema.String),
  strips: Schema.Array(Schema.Struct({ label: Schema.String, digits: Schema.String })),
  flags: Schema.Array(Schema.String),
  picture: Schema.optional(Png),
  written: Schema.optional(Written),
})
export type Rhythm = typeof Rhythm.Type

/** `corte listen`: the mix's loudness, each voice's margin over what plays under it, what was heard. */
export const Listen = Schema.TaggedStruct("Listen", {
  file: Schema.String,
  loudness: Decibels,
  truePeak: Decibels,
  platform: Schema.Finite,
  /** The loudness it's delivered at, when one was asked for: the mark its loudness is held against. */
  delivery: Schema.optional(Schema.Finite),
  /** How far a voice must stand over what's under it to be made out, in dB. */
  clear: Schema.Finite,
  lines: Schema.Array(
    Schema.Struct({
      startFrame: Schema.Int,
      margin: Decibels,
      who: Schema.String,
      text: Schema.String,
      understood: Schema.optional(Schema.Finite),
      heard: Schema.optional(Schema.String),
    }),
  ),
  /** What the film listens to with `Mix.listen`: how loud each runs, in dBFS, and its onsets' frames. */
  listened: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      nest: Schema.optional(Schema.String),
      quiet: Decibels,
      loud: Decibels,
      onsets: Schema.Array(Schema.Int),
    }),
  ),
  warnings: Schema.Array(Warning),
  fps: Schema.Finite,
  hint: Schema.optional(Schema.String),
})
export type Listen = typeof Listen.Type

/** `corte check`: what it found, by kind. */
export const Check = Schema.TaggedStruct("Check", {
  file: Schema.String,
  frames: Schema.Int,
  startFrame: Schema.optional(Schema.Int),
  scene: Schema.optional(Schema.String),
  fps: Schema.Finite,
  sections: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      findings: Schema.Array(
        Schema.Struct({ frame: Schema.Int, severity: Schema.Literals(["error", "warning"]), text: Schema.String }),
      ),
    }),
  ),
})
export type Check = typeof Check.Type

/** `corte captions`: each caption at its time, and the file. */
export const Captions = Schema.TaggedStruct("Captions", {
  file: Schema.String,
  fps: Schema.Finite,
  cues: Schema.Array(Schema.Struct({ startFrame: Schema.Int, endFrame: Schema.Int, text: Schema.String })),
  written: Written,
  note: Schema.optional(Schema.String),
})

/** `corte doctor`: what this machine can do, each thing ready or how to get it. */
export const Doctor = Schema.TaggedStruct("Doctor", {
  platform: Schema.String,
  checks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      ok: Schema.Boolean,
      detail: Schema.String,
      for: Schema.String,
      next: Schema.optional(Schema.String),
    }),
  ),
  summary: Schema.String,
})

/** What went wrong: the message, and what to run or ask next. */
export const Problem = Schema.TaggedStruct("Problem", {
  message: Schema.String,
  next: Schema.optional(Schema.String),
  ask: Schema.optional(Schema.String),
})

/** `corte render`: the film's barcode, what was written, and where the time went. */
export const Rendered = Schema.TaggedStruct("Rendered", {
  count: Schema.Int,
  fps: Schema.Finite,
  width: Schema.Int,
  height: Schema.Int,
  shots: Rendering.fields.shots,
  colors: Rendering.fields.colors,
  written: Written,
  milliseconds: Schema.Finite,
  prepareMs: Schema.Finite,
  sceneMs: Schema.Finite,
  rasterMs: Schema.Finite,
  ffmpeg: Schema.optional(Schema.Struct({ cpuSeconds: Schema.Finite, wallSeconds: Schema.Finite })),
  processes: Schema.Int,
  memory: Schema.optional(Schema.Finite),
  /** The CPU the render's processes used, every thread's, and the machine's cores. */
  cpu: Schema.optional(Schema.Struct({ ms: Schema.Finite, cores: Schema.Int })),
  /** Each shot's frames: how many, the wait for them, and their work, in the order they play. */
  spent: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      startFrame: Schema.Int,
      frames: Schema.Int,
      waitMs: Schema.Finite,
      sceneMs: Schema.Finite,
      rasterMs: Schema.Finite,
      cpuMs: Schema.Finite,
      rssMiB: Schema.Finite,
      parts: Schema.Array(Measure.Part),
      /** Its picture's bitrate in the written file, in kilobits a second, when it could be read back. */
      kbps: Schema.optional(Schema.Finite),
    }),
  ),
  /** The frames that took the most work, the costliest first. */
  slowest: Schema.Array(
    Schema.Struct({
      frame: Schema.Int,
      shot: Schema.optional(Schema.String),
      sceneMs: Schema.Finite,
      rasterMs: Schema.Finite,
      parts: Schema.Array(Measure.Part),
    }),
  ),
  /** What drawing the frames was made of, and preparing, added up, the longest first. */
  parts: Schema.Array(Measure.Part),
  prepareParts: Schema.Array(Measure.Part),
  /** What the measures show, with the command to run next when there's one. */
  findings: Schema.Array(
    Schema.Struct({ code: Schema.String, message: Schema.String, next: Schema.optional(Schema.String) }),
  ),
})

export type Rendered = typeof Rendered.Type

/** A command's card. */
export const Shown = Schema.Union([
  Frame,
  Strip,
  Timeline,
  Inspect,
  Motion,
  Snapshot,
  Find,
  Listen,
  Rhythm,
  Check,
  Captions,
  Doctor,
  Problem,
  Rendered,
])
export type Shown = typeof Shown.Type
