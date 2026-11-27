# tiny-png

A lossless PNG re-encoder built for make.fun's
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127)
bounty: it rewrites 1280×720 RGBA screenshots as the smallest exact PNG it can
find.

How it works (all in `squeeze.mjs`, written from scratch for this entry):

- **Colour forms** — palette (≤256 colours, in count, luminance, greedy
  nearest-colour and first-appearance orders), grey / grey+alpha, RGB / RGBA,
  plus a single-colour `tRNS` key when the image has one transparent colour.
- **Per-row filters** — every row gets its own filter by minimum signed-abs
  sum, fewest distinct byte pairs, or per-row brute force weighed by a level-1
  zlib run over the bytes already written.
- **zlib** — finalists are compressed at level 9 under several strategies and
  the smallest file wins. All choices are by measured byte counts, so two runs
  write identical bytes.

Run it on the practice set with:

```
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```
