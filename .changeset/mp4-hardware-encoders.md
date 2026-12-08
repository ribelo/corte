---
"corte-video": minor
---

Add optional `--encoder` (`libx264`, `h264_nvenc`, `h264_videotoolbox`) for MP4 output in `Movie.write`, `Movie.sink`, `Movie.render`, and `corte render`, with encoder-aware `--incremental` segment cache keys, `--processes` forwarding, and `corte doctor` detection.
