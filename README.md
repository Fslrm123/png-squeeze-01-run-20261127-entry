# png-squeeze-01 — lossless PNG re-encoder

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Fslrm123/png-squeeze-01-run-20261127-entry/rank.svg)](https://make.fun/c/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Fslrm123/png-squeeze-01-run-20261127-entry/reward.svg)](https://make.fun/c/png-squeeze-01-run-20261127)

A lossless PNG re-encoder for the make.fun "png-squeeze-01" bounty. It rewrites
each 1280×720 screenshot as a valid PNG in as few bytes as possible, with every
pixel's RGBA value preserved exactly.

Approach: lossless form screening (palette with several entry orders, grey,
grey+alpha, RGB, RGBA, tRNS-key), two-stage filter screening (fixed filters,
minsum, entropy, brute-force per-row trials), and an original optimal-parsing
DEFLATE encoder (multi-candidate match finding, shortest-path parse under
iterated Huffman bit-costs, package-merge length-limited Huffman). Every output
is inflate-verified before use; the program is deterministic and uses only Node
built-ins.
