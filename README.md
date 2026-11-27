# PNG screenshot compressor

A lossless PNG re-encoder for the make.fun `png-squeeze-01` bounty: it
rewrites each 1280x720 screenshot as the smallest exact PNG it can.

## How it works

For every instance, `main.ts`:

1. Decodes the stored RGBA input PNG.
2. Chooses the smallest lossless form — palette (by count or by
   luminance), grey, grey+alpha, RGB or RGBA — plus a `tRNS` key when a
   single fully-transparent colour exists.
3. Chooses each row's filter (fixed Sub/Up/Average/Paeth, minimum-sum,
   fewest-distinct-pairs, and per-row brute force), screening every
   choice with zlib level 6.
4. Compresses the filtered bytes with its own lazy-matching DEFLATE
   encoder (deep hash-chain match search, zlib-style lazy decisions with
   the chain quartered after a long match; dynamic, fixed or stored
   blocks, whichever is smallest), falling back to zlib level 9 whenever
   that is smaller.
5. Writes the answer as a standard PNG (IHDR, PLTE, tRNS, IDAT, IEND),
   bit depth 8, non-interlaced.

The program is deterministic: fixed work budgets only, no clock, no
randomness, no network, no files outside `/input`, `/output`, `/bot`.
It runs the whole 8-instance set in one process, inside the 60-second
wall.

## Layout

- `main.ts` — the whole program (Node 22, built-ins only)
- `LICENSE` — MIT
- `.makefun/owner.json` — the claim file naming the payout wallet
