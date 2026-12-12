# Bitbound

[Play in your browser](https://mottopanikeiku.github.io/bitbound-quantization-quest/) · Keyboard or touch · Saves stay in this browser

In this pixel-art RPG, you cast spells by snapping a creature’s numbers to a grid. That’s quantization. The closer the fit, the harder you hit. More bits buy more levels but leave fewer bytes for the next spell.

**Try this against Nib.** Choose **SNAP**. Hold Shift (STEADY on touch) to slow the moving bracket. Press Enter (A) when it just covers the white dots. A tighter range puts levels closer together, but dots beyond the edges turn orange.

![Locking Nib’s 4-bit grid, then pressing ↓ on the result to inspect a dot and its error](assets/battle.gif)

**Follow one dot.** Press ↑ or ↓ on the result to inspect the largest error in that row. The lens shows **input → code → rebuilt**. Error is *rebuilt minus input*: a negative error means the rebuilt value is lower. With Balance, the grid takes a rescaled activation or weight as its input.

Use ↑↓ to move between dots and ←→ to switch rows. Esc (B) closes the lens; Enter (A) continues the battle.

Missed the result? Choose **SCAN** on your next turn, press → for **Last snap**, then Enter (A) to inspect it. SCAN and TUNE are free. GUARD spends a turn to brace and recover 12 bytes.

Move with WASD or the arrows, run with Shift, open the Journal with J and toggle music with M. Phones get an on-screen pad.

## The island

Seven guardians each teach one technique through a battle and a bridge puzzle.

| Guardian | Technique | What it teaches |
| --- | --- | --- |
| Nib | Bit Dial | Bit width sets the number of levels, and the range trades rounding against clipping |
| Chime | Zero-Shift | A zero-point lets an affine grid fit mostly-positive values |
| Brine | Tide Gauge | Calibrate a range on sample data, then face inputs you haven't seen |
| Spindle | Group Rulers | Separate scales keep small values alive next to large ones |
| Cinder | Spotlight | Weights paired with big inputs matter more |
| Vesper | Balance | SmoothQuant-style rescaling moves range between activations and weights |
| Auric | Bit Budget | Mixed precision spends more bits on sensitive heads |

Befriending them brings the island's colours back, and once you have two friends you can drop into the Static Well, a seeded dungeon with a warden every fifth floor. There are also 21 staticling species to collect, rival duels against Fen Float and a Journal that keeps track of it all.

The tensors are small hand-made examples rather than weights from a real model, and the formulas, packet layout and paper links are in [RESEARCH.md](RESEARCH.md).

## Development

With Node 22.12 or newer:

```sh
npm ci
npm run dev
```

Append `?battle=nib&nosave` to the dev URL to try the first fight without writing a save. `npm test` runs the game-logic tests; `npm run build` creates the production bundle.

The sprites, tiles, pixel font and music are generated in JavaScript with Canvas and Web Audio. [MIT license](LICENSE).
