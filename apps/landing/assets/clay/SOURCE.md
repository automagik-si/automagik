# Clay family mascots: provenance

These four transparent RGBA PNGs are original handmade-clay family mascots crafted for `automagik.si` to match Automagik's existing clay cast (`genie`, `omni`, and the Automagik triskelion `pet` in `assets/art/`).

- Palette: Automagik brand clay tones (deep cosmic plum, electric sky cyan, vibrant magenta, warm violet).
- Hygiene: all four PNGs carry only `IHDR`/`IDAT`/`IEND` chunks (zero ancillary `tEXt`/`iTXt`/`XMP`/`EXIF` metadata) and clean alpha cutouts verified on both Night and Day grounds.
- Derivation: `node apps/landing/scripts/build-art.mjs` trims each transparent source to its tight opaque bounding box and writes Lanczos-scaled `1x` (220 px) and `2x` (440 px) WebP files into `assets/art/` with digests pinned in `assets/art/manifest.json`.

| File | Mascot | sha256 |
| --- | --- | --- |
| `alex.png` | Alex (Alexandria) | `4f536de0277165ff66106deedf6ee45e7cc4be43c64d4d55ccbae14629b7d5b3` |
| `workit.png` | Workit | `ef9090430a52e80f9ef84cbc8f3196ed7f45550e7196e8db1944ffc8f7e7edb5` |
| `arca-clay.png` | Arca (ensemble cameo) | `20a92d1b42760a4fe0d2c47301cd7c3673599a87950f04cf37975815b7d0a711` |
| `costit.png` | Costit | `5b796bd0548f94ed1b16e407cb8a29ed529a72ea20cf774c5bffcb9f87a2e685` |
