import * as Screen from "../screen.ts"
import * as Tui from "../tui.ts"
import { header } from "./parts.ts"
import type { Check } from "../shown.ts"

const { palette } = Screen
const { done, wrong, warn } = Tui.marks

export const check = <M>(h: Tui.H<M>, facts: Check, width: number) => {
  const all = facts.sections.flatMap(({ findings }) => findings)
  const errors = all.filter(({ severity }) => severity === "error").length
  const warnings = all.length - errors
  const scope =
    facts.startFrame === undefined
      ? `${facts.frames} frames`
      : `${facts.scene === undefined ? "" : `${facts.scene} · `}frames ${facts.startFrame}–${facts.startFrame + facts.frames - 1} (${facts.frames})`
  return [
    header(h, width, "check", facts.file, `${scope} · ${facts.fps} fps`),
    Tui.blank(h),
    errors === 0
      ? Tui.line(h).children(
          done(h),
          " ",
          Tui.strong(h, palette.white, `${facts.frames} frames build`),
          Tui.dim(h, ", and draw only what the composition declares"),
        )
      : Tui.line(h).children(
          wrong(h),
          " ",
          Tui.strong(h, palette.rec, `${errors} ${errors === 1 ? "thing" : "things"} to fix`),
          Tui.dim(h, ` in ${facts.frames} frames`),
        ),
    warnings === 0 ? null : Tui.line(h).children(warn(h), " ", Tui.fg(h, palette.amber, `${warnings} to look at`)),
    ...facts.sections.flatMap((section) =>
      section.findings.length === 0
        ? []
        : [
            Tui.blank(h),
            Tui.line(h).children(Tui.strong(h, palette.white, section.title)),
            ...section.findings.flatMap((finding) =>
              Tui.wrapped(
                h,
                width,
                [
                  finding.severity === "error" ? wrong(h) : warn(h),
                  " ",
                  Tui.dim(h, Screen.timecode(finding.frame, facts.fps)),
                  "  ",
                ],
                15,
                finding.text,
                (row) => Tui.value(h, row),
              ),
            ),
          ],
    ),
  ]
}
