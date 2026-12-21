import * as Config from "effect/Config"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as CliError from "effect/cli/CliError"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import type * as Composition from "@corte/core/Composition"
import * as Rate from "@corte/core/internal/rate"
import * as Check from "../reading/check.ts"
import { answer, near } from "../terminal/answer.ts"
import type * as Cards from "../terminal/cards/index.ts"
import { answering, Json } from "../terminal/report.ts"
import * as Monitor from "../terminal/monitor.ts"
import { sourceArgs } from "../flags.ts"
import { prepare } from "../film.ts"

const safeArea = Flag.String("safe-area").pipe(
  Flag.withSchema(Check.SafeAreaText),
  Flag.withDescription(
    "Also warn of text past margins at the edges, as a platform's interface covers: one share of the frame's width and height for every edge (0.05), or four, top,right,bottom,left (0.15,0.18,0.35,0.11 for 9:16)",
  ),
  Flag.optional,
)

const processes = Flag.Int("processes").pipe(
  Flag.withSchema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 64 }))),
  Flag.withDescription(
    "Check in this many processes, each its share of the frames (default: automatic for longer films, 1 for short ones)",
  ),
  Flag.optional,
)

const coresHere = Effect.sync(() => Math.max(1, globalThis.navigator?.hardwareConcurrency ?? 1))
const encodePartConfig = Schema.encodeSync(Check.PartConfig)
const decodePartConfig = Schema.decodeUnknownEffect(Check.PartConfig)
const encodePart = Schema.encodeSync(Check.PartJson)
const decodePart = Schema.decodeUnknownEffect(Check.PartJson)
const encodeSafeArea = Schema.encodeSync(Check.SafeAreaText)

/**
 * Splits frame checking across `shares` child processes of this command, each checking its
 * contiguous slice of frames and writing its partial result to a temporary file, then merges the
 * slices into the same `Check.Report` a single-process check produces.
 */
const inProcesses = Effect.fnUntraced(function* ({
  composition,
  input,
  nest,
  margin,
  shares,
  prepared,
  checked,
}: {
  readonly composition: string
  readonly input: Option.Option<Schema.Json>
  readonly nest: string | undefined
  readonly margin: Option.Option<Check.Margins>
  readonly shares: number
  readonly prepared: Composition.Prepared<unknown>
  readonly checked: (frames: number) => Effect.Effect<void>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "corte-check-" })
  const inputFile = Option.isSome(input) ? path.join(directory, "input.json") : undefined
  if (Option.isSome(input) && inputFile !== undefined) {
    yield* fs.writeFileString(inputFile, JSON.stringify(input.value))
  }
  const { durationInFrames } = prepared.video
  const parts = Array.from({ length: shares }, (_, index) => {
    const from = Math.floor((durationInFrames * index) / shares)
    const to = Math.floor((durationInFrames * (index + 1)) / shares)
    return { index, from, to, file: path.join(directory, `part-${String(index).padStart(3, "0")}.json`) }
  })
  const [runtime, script] = yield* Effect.sync(() => [process.execPath, process.argv[1] ?? ""] as const)
  const doneByPart = Array.from({ length: shares }, () => 0)
  const results = yield* Effect.forEach(
    parts,
    Effect.fnUntraced(function* ({ index, from, to, file }) {
      const label = `[${index + 1}/${shares}]`
      const child = yield* spawner.spawn(
        ChildProcess.make(
          runtime,
          [
            script,
            "check",
            composition,
            "--processes",
            "1",
            ...(nest === undefined ? [] : ["--nest", nest]),
            ...(inputFile === undefined ? [] : ["--input", inputFile]),
            ...(Option.isSome(margin) ? ["--safe-area", encodeSafeArea(margin.value)] : []),
          ],
          {
            stdout: "ignore",
            env: { [Check.partVariable]: encodePartConfig({ from, to, output: file }) },
            extendEnv: true,
          },
        ),
      )
      const tail: Array<string> = []
      yield* child.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          const done = Check.readProgress(line)
          if (done !== undefined) {
            doneByPart[index] = done
            return checked(doneByPart.reduce((sum, count) => sum + count, 0))
          }
          tail.push(line)
          if (tail.length > 12) tail.shift()
          return Console.error(`${label} ${line}`)
        }),
      )
      const code = yield* child.exitCode
      if (code !== 0) {
        return yield* new CliError.UserError({
          userMessage: `Part ${index + 1} of ${shares}, frames ${from} to ${to}, failed:\n${tail.join("\n")}`,
          cause: code,
        })
      }
      const raw = yield* fs.readFileString(file)
      return yield* decodePart(raw).pipe(
        Effect.mapError(
          (cause) =>
            new CliError.UserError({
              userMessage: `Part ${index + 1} of ${shares}, frames ${from} to ${to}, wrote an unreadable check result`,
              cause,
            }),
        ),
      )
    }, Effect.scoped),
    { concurrency: shares },
  )
  yield* checked(durationInFrames)
  return yield* Check.merge(prepared, results)
})

export const check = Command.make(
  "check",
  { ...sourceArgs, safeArea, processes },
  Effect.fn("CLI.check")(
    function* ({ composition, input, nest, safeArea: margin, processes: processCount }) {
      // Worker mode: check one frame slice, write its partial result to disk, and exit silently.
      const partEnv = yield* Config.option(Config.String(Check.partVariable)).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
      )
      if (Option.isSome(partEnv) && partEnv.value !== "") {
        const config = yield* decodePartConfig(partEnv.value).pipe(
          Effect.mapError((cause) => new CliError.UserError({ userMessage: "Invalid CORTE_CHECK_PART value", cause })),
        )
        const fs = yield* FileSystem.FileSystem
        const prepared = yield* prepare(composition, input, nest)
        const span = Math.max(0, config.to - config.from)
        let reported = -16
        const part = yield* Check.checkRange(prepared, {
          from: config.from,
          to: config.to,
          ...(Option.isSome(margin) ? { safeArea: margin.value } : {}),
          checked: (done) => {
            if (done - reported < 16 && done < span) return Effect.void
            reported = done
            return Console.error(Check.progressLine(done))
          },
        })
        yield* fs.writeFileString(config.output, encodePart(part))
        return
      }
      const file = yield* near(composition)
      const prepared = yield* Monitor.spinning(`preparing ${file}`, prepare(composition, input, nest))
      const { fps, durationInFrames } = prepared.video
      const cores = yield* coresHere
      const requested = Option.isSome(processCount)
        ? processCount.value
        : Check.defaultProcesses(durationInFrames, cores)
      const shares = Math.min(requested, durationInFrames)
      const report =
        shares > 1
          ? yield* Monitor.progress(
              `checking ${durationInFrames} frames in ${shares} processes`,
              durationInFrames,
              (checked) =>
                inProcesses({
                  composition,
                  input,
                  nest: Option.getOrUndefined(nest),
                  margin,
                  shares,
                  prepared,
                  checked,
                }),
            )
          : yield* Monitor.progress(`checking ${durationInFrames} frames`, durationInFrames, (checked) =>
              Check.check(prepared, { ...(Option.isSome(margin) ? { safeArea: margin.value } : {}), checked }),
            )
      const at = (frame: number) => `frame ${String(frame).padEnd(6)} ${(frame / fps).toFixed(1).padStart(6)}s`
      const errors = report.picture.filter(({ severity }) => severity === "error").length
      const found = report.undeclared.length + report.broken.length + errors
      const lines = [
        `${report.frames} frames · ${Rate.format(fps)}, each built and laid out as a render does`,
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
    "Build and lay out every frame, as a render does without drawing it, and name the fonts, images, videos and sources a frame draws that the composition doesn't declare, the frames that fail, layouts that contradict themselves, text that doesn't fit its box, what a group places past its box, text maxLines cut, text cut by the frame's edge, its texture's or, with --safe-area, the safe area's, characters a font lacks, and footage heard but never drawn or drawn on after its sound was stopped",
  ),
)
