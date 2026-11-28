[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Kamprett92/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Kamprett92/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze-01-run-20261127

Squeeze 1280×720 RGBA screenshots into the smallest lossless PNG: `main.ts`
(Node 22, built-ins only) decodes each screenshot, screens every lossless
form and filter the PNG spec allows, and re-encodes the winner with a
zopfli-style optimal-parsing deflate — all deterministic, inside the 60 s wall.

## Approach

1. **Decode** the stored input PNG to RGBA (general decoder: bit depth 8,
   colour types 0/2/3/4/6, only IHDR/PLTE/tRNS/IDAT/IEND).
2. **Screen forms.** Palette (≤256 colours, count and luminance order),
   grey / grey+alpha (every pixel grey), RGB (opaque), RGBA, and a tRNS-key
   form when one transparent value covers all non-opaque pixels.
3. **Screen filters** per form: none, fixed 1/2/4, per-row minimum-sum,
   per-row fewest-pairs, and per-row brute force (each row's five filters
   weighed by zlib). The winner is the form+filter pair whose zlib level-6
   stream is smallest.
4. **Deflate.** The winner's filtered bytes are re-encoded with an
   optimal-parsing deflate (hash-chain LZ77 with a 64-candidate chain and a
   prune, DP optimal parse that considers every length-code bucket's longest
   length, dynamic Huffman via package-merge, 256 KiB blocks, plus a
   fixed-Huffman fallback per block); whichever of that stream and zlib
   level 9 is smaller wins. A 35 s wall budget skips the zopfli pass for
   later images so the run always finishes inside the 60 s limit.
5. **Write** IHDR / PLTE / tRNS / IDAT / IEND and nothing else.

## Practice set

| instance | theme | bytes | points |
| --- | --- | --- | --- |
| i001 | flat | 12,407 | 723 |
| i002 | rich | 51,852 | 706 |
| i003 | alpha | 100,367 | 713 |
| i004 | grey | 101,910 | 719 |
| i005 | flat | 16,552 | 742 |
| i006 | rich | 172,884 | 711 |
| i007 | alpha | 60,935 | 701 |
| i008 | grey | 24,897 | 714 |

Total **716,149** on the practice set (house baseline fixed-paeth: 420,399),
in ~33 s wall. Every instance answered, deterministic across runs
(two runs byte-identical).
