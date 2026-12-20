# Product and media assets

The root MIT license covers the Audio Forge Foundry VTT module's source code
and documentation. It does not license the Audio Forge application or grant
general rights to use the Audio Forge name or branding.

Slashpaf permits the Audio Forge glyph in `assets/audioforge-glyph.svg` and the
copy embedded in `styles/module.css` to be redistributed unchanged only as part
of this module and its release package. The Audio Forge name may be used to
identify this module and its listing. These permissions do not cover standalone
use or use in a different module, plugin, or product. Forks reusing the MIT
code must replace the Audio Forge artwork and branding.

## Vendored third-party libraries

`scripts/rooms/vendor/opus-decoder.min.js` is `opus-decoder` 0.7.12
(Copyright 2021-2026 Ethan Halsall, MIT License,
https://github.com/eshaz/wasm-audio-decoders). It is loaded lazily as a WASM
fallback when WebCodecs `AudioDecoder` is unavailable (for example, on plain
HTTP LAN origins).
