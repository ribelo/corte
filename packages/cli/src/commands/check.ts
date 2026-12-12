import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as MovieInternal from "@corte/core/internal/movie"
import * as Rate from "@corte/core/internal/rate"
import * as Check from "../reading/check.ts"
import * as Position from "../reading/position.ts"
import { answer, near } from "../terminal/answer.ts"
import type * as Cards from "../terminal/cards/index.ts"
import { answering, Json } from "../terminal/report.ts"
import * as Monitor from "../terminal/monitor.ts"
import { namedScene, range, sourceArgs } from "../flags.ts"
import { prepare } from "../film.ts"

const safeArea = Flag.String("safe-area").pipe(
  Flag.withSchema(Check.SafeAreaText),
  Flag.withDescription(
    "Also warn of text past margins at the edges, as a platform's interface covers: one share of the frame's width and height for every edge (0.05), or four, top,right,bottom,left (0.15,0.18,0.35,0.11 for 9:16)",
  ),
  Flag.optional,
)

export const check = Command.make(
  "check",
  { ...sourceArgs, scene: namedScene, range, safeArea },
  Effect.fn("CLI.check")(
    function* ({ composition, input, nest, scene, range, safeArea: margin }) {
      const file = yield* near(composition)
      const prepared = yield* Monitor.spinning(`preparing ${file}`, prepare(composition, input, nest))
      const { fps, durationInFrames } = prepared.video
      const span = Option.isSome(range) ? yield* Position.toSpan(range.value, fps) : undefined
      const selected = yield* MovieInternal.select(prepared, { scene: Option.getOrUndefined(scene), span })
      const count = selected?.durationInFrames ?? durationInFrames
      const report = yield* Monitor.progress(`checking ${count} frames`, count, (checked) =>
        Check.check(prepared, {
          ...(selected === undefined ? {} : { span: { startFrame: selected.startFrame, durationInFrames: count } }),
          ...(Option.isSome(margin) ? { safeArea: margin.value } : {}),
          checked,
        }),
      )
      const at = (frame: number) => `frame ${String(frame).padEnd(6)} ${(frame / fps).toFixed(1).padStart(6)}s`
      const errors = report.picture.filter(({ severity }) => severity === "error").length
      const found = report.undeclared.length + report.broken.length + errors
      const scope =
        selected === undefined
          ? `${report.frames} frames`
          : `${Option.isSome(scene) ? `${scene.value} · ` : ""}frames ${selected.startFrame}–${selected.startFrame + count - 1} (${report.frames})`
      const lines = [
        `${scope} · ${Rate.format(fps)}, each built and laid out as a render does`,
        ...(found === 0 ? ["Every frame builds, and draws only what the composition declares"] : []),
        ...(report.undeclared.length > 0 ? ["\nNot declared"] : []),
        ...report.undeclared.map(
          ({ firstFrame, lastFrame, frames, message }) =>
            `${at(firstFrame)}  ${message} (on ${frames} ${frames === 1 ? "frame" : `frames, to frame ${lastFrame}`})`,
        ),
        ...(report.broken.length > 0 ? ["\nFrames that don't build or draw"] : []),
        ...report.broken.map(
          ({ firstFrame, frames, message }) =>
            `${at(firstFrame)}  ${message}${frames === 1 ? "" : ` (and ${frames - 1} more ${frames === 2 ? "frame" : "frames"})`}`,
        ),
        ...(report.picture.length > 0 ? ["\nThe picture"] : []),
        ...report.picture.map(
          ({ firstFrame, lastFrame, frames, severity, code, shot, message }) =>
            `${at(firstFrame)}  ${severity} ${code}${shot === undefined ? "" : ` in ${shot}`}: ${message} (on ${frames} ${frames === 1 ? "frame" : `frames, to frame ${lastFrame}`})`,
        ),
        ...(report.footage.length > 0 ? ["\nFootage"] : []),
        ...report.footage.map(
          ({ firstFrame, lastFrame, frames, severity, code, nest, shot, message }) =>
            `${nest === undefined ? at(firstFrame) : `nest ${nest}, ${at(firstFrame)}`}  ${severity} ${code}${shot === undefined ? "" : ` in ${shot}`}: ${message} (on ${frames} ${frames === 1 ? "frame" : `frames, to frame ${lastFrame}`})`,
        ),
      ]
      const card = Effect.succeed<Cards.Shown>({
        _tag: "Check",
        file,
        frames: report.frames,
        ...(selected === undefined ? {} : { startFrame: selected.startFrame }),
        ...(Option.isSome(scene) ? { scene: scene.value } : {}),
        fps,
        sections: [
          {
            title: "Not declared",
            findings: report.undeclared.map(({ firstFrame, lastFrame, frames, message }) => ({
              frame: firstFrame,
              severity: "error" as const,
              text: `${message} (on ${frames} ${frames === 1 ? "frame" : `frames, to frame ${lastFrame}`})`,
            })),
          },
          {
            title: "Frames that don't build or draw",
            findings: report.broken.map(({ firstFrame, frames, message }) => ({
              frame: firstFrame,
              severity: "error" as const,
              text: `${message}${frames === 1 ? "" : ` (and ${frames - 1} more ${frames === 2 ? "frame" : "frames"})`}`,
            })),
          },
          {
            title: "The picture",
            findings: report.picture.map(({ firstFrame, lastFrame, frames, severity, code, shot, message }) => ({
              frame: firstFrame,
              severity,
              text: `${code}${shot === undefined ? "" : ` in ${shot}`}: ${message} (on ${frames} ${frames === 1 ? "frame" : `frames, to frame ${lastFrame}`})`,
            })),
          },
          {
            title: "Footage",
            findings: report.footage.map(({ firstFrame, lastFrame, frames, severity, code, nest, shot, message }) => ({
              frame: firstFrame,
              severity,
              text: `${nest === undefined ? "" : `nest ${nest}: `}${code}${shot === undefined ? "" : ` in ${shot}`}: ${message} (on ${frames} ${frames === 1 ? "frame" : `frames, to frame ${lastFrame}`})`,
            })),
          },
        ],
      })
      if (found === 0) return yield* answer(report, lines, card)
      const message = `${found} ${found === 1 ? "thing" : "things"} to fix: declare what's named, fix the frames that fail, and make what overflows fit`
      if (yield* Json) yield* Console.log(JSON.stringify({ ok: false, code: "check_failed", message, ...report }))
      else yield* answer(report, lines, card)
      return yield* new Check.CheckFailed({ message, reported: true })
    },
    Effect.scoped,
    answering,
  ),
).pipe(
  Command.withDescription(
    "Build and lay out every frame, or one --scene or --range, as a render does without drawing it, and name the fonts, images, videos and sources a frame draws that the composition doesn't declare, the frames that fail, layouts that contradict themselves, text that doesn't fit its box, what a group places past its box, text maxLines cut, text cut by the frame's edge, its texture's or, with --safe-area, the safe area's, characters a font lacks, and footage heard but never drawn or drawn on after its sound was stopped",
  ),
  Command.withExamples([
    { command: "corte check Film.ts", description: "Every frame of the film" },
    { command: "corte check Film.ts --scene Lot", description: "One shot, by the name Film.shot gave it" },
    {
      command: "corte check Film.ts --range 20s:32s",
      description: "A stretch of the film, by frames, seconds or timecodes",
    },
    {
      command: "corte check Film.ts --scene Lot --range 0s:4s --safe-area 0.05",
      description: "The first four seconds of one shot, with a 5% safe-area margin",
    },
  ]),
)
