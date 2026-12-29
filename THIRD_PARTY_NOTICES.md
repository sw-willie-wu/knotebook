# Third-Party Notices

Knotebook's own code is MIT-licensed (see [LICENSE](./LICENSE)). This file lists
bundled third-party assets that carry a different license, and, in the last
section, what the optional attachment text extractor images contain.

## Playfair Display (font)

- **Package:** [`@fontsource/playfair-display`](https://www.npmjs.com/package/@fontsource/playfair-display) — bundled as a static font asset in the web app's build output (the sidebar logo's "K"). The browser-tab icon (`apps/web/public/favicon.svg`), the iOS home-screen icon (`apple-touch-icon.png`) and the installed-app icons (`icon-192.png`, `icon-512.png`, `icon-maskable-512.png`) are drawn from that font's bold italic "K" glyph (converted to an SVG path with opentype.js from `files/playfair-display-latin-700-italic.woff`; the recipe is in the comment inside `favicon.svg`). The installed-app icons are that path in white on a full-bleed `#676f97` square, rasterized in Chromium by `scripts/generate-pwa-icons.mjs`: scaled 0.79 about the centre of the 64-unit box for `icon-192.png` and `icon-512.png` (matching `apple-touch-icon.png`), 0.6 for `icon-maskable-512.png` so the glyph stays inside the maskable safe zone.
- **Copyright:** Copyright 2017 The Playfair Display Project Authors (https://github.com/clauseggers/Playfair-Display), with Reserved Font Name "Playfair Display".
- **License:** SIL Open Font License, Version 1.1 (OFL-1.1).
- **Full license text:** the `LICENSE` file inside the installed package (`node_modules/@fontsource/playfair-display/LICENSE`), also available at https://scripts.sil.org/OFL.

## KaTeX fonts

- **Package:** [`katex`](https://www.npmjs.com/package/katex) 0.16.47 — math blocks are drawn with it, and the web app loads it on demand. KaTeX's code is MIT-licensed (Copyright (c) 2013-2020 Khan Academy and other contributors; the `LICENSE` file inside the installed package, `node_modules/katex/LICENSE`). The 20 fonts in 12 families in its `dist/fonts/` (the families `KaTeX_AMS`, `KaTeX_Caligraphic`, `KaTeX_Fraktur`, `KaTeX_Main`, `KaTeX_Math`, `KaTeX_SansSerif`, `KaTeX_Script`, `KaTeX_Size1` to `KaTeX_Size4` and `KaTeX_Typewriter`; each font as woff2, woff and ttf) are bundled as static font assets in the web app's build output.
- **Copyright:** Copyright (c) 2009-2010, Design Science, Inc. (<www.mathjax.org>) and Copyright (c) 2014-2018 Khan Academy (<www.khanacademy.org>), with Reserved Font Names KaTeX_AMS, KaTeX_Caligraphic, KaTeX_Fraktur, KaTeX_Main, KaTeX_Math, KaTeX_SansSerif, KaTeX_Script, KaTeX_Size1, KaTeX_Size2, KaTeX_Size3, KaTeX_Size4 and KaTeX_Typewriter (as written in each font file's own name table).
- **License:** SIL Open Font License, Version 1.1 (OFL-1.1).
- **Full license text:** the npm package ships only the MIT license of KaTeX's code, not the OFL, so the text is at https://scripts.sil.org/OFL (the address each font file gives for its license).
- **Modification:** none. The font files are used exactly as the package ships them: not subset, converted or edited, and byte-for-byte identical to the package's files in the build output. The build only rewrites the font addresses in KaTeX's stylesheet, and embeds the smallest font, `KaTeX_Size3-Regular.woff2`, in that stylesheet instead of copying it as a separate file, with the same bytes.

## jsdiff (`diff`)

- **Package:** [`diff`](https://www.npmjs.com/package/diff) — bundled into the web app's build output (the version-history preview compares two versions of a note with it).
- **Copyright:** Copyright (c) 2009-2015, Kevin Decker <kpdecker@gmail.com>.
- **License:** BSD 3-Clause License (BSD-3-Clause).
- **Full license text:** the `LICENSE` file inside the installed package (`node_modules/diff/LICENSE`).

## entities (`entities`)

- **Package:** [`entities`](https://www.npmjs.com/package/entities) — bundled into the web app's build output through `markdown-it`, which formats AI chat answers.
- **Copyright:** Copyright (c) Felix Böhm.
- **License:** BSD 2-Clause License (BSD-2-Clause).
- **Full license text:** the `LICENSE` file inside the installed `entities` package.

## BlockNote (`@blocknote/core`, modified)

- **Package:** [`@blocknote/core`](https://www.npmjs.com/package/@blocknote/core) 0.52.1 — bundled into the web app's build output (the note editor) and shipped in the container image. Its source code is at https://github.com/TypeCellOS/BlockNote (`packages/core`). `@blocknote/react` and `@blocknote/mantine` 0.52.1, which the web app also bundles, are under the same license and are not modified.
- **License:** Mozilla Public License, Version 2.0 (MPL-2.0).
- **Full license text:** the `LICENSE` file inside the installed package (`node_modules/@blocknote/core/LICENSE`), also available at https://www.mozilla.org/MPL/2.0/.
- **Modification:** Knotebook ships `@blocknote/core` modified. The only change is [`patches/@blocknote__core@0.52.1.patch`](./patches/@blocknote__core@0.52.1.patch) in this repository, applied with `pnpm patch`. It makes two changes: it adds `<` to the characters a backslash can escape in the package's Markdown parser, and its autolink extension skips transactions that y-prosemirror applies from the Yjs document (those with `y-sync$` meta).

## Lucide (icon paths, adapted)

- **Source:** [Lucide](https://lucide.dev) (https://github.com/lucide-icons/lucide). It is not an npm dependency of Knotebook: the SVG path data of a number of its icons was copied and adapted, in the same style, into the inline icon components `apps/web/src/components/ui/icons.tsx` and `apps/web/src/components/ui/icons-extra.tsx` (each adapted icon is marked with a comment naming the Lucide icon it comes from). They are bundled into the web app's build output.
- **Copyright:** Copyright (c) 2026 Lucide Icons and Contributors. Some of the Lucide icons are derived from Feather, Copyright (c) 2013-present Cole Bemis (MIT License); the upstream license file lists which.
- **License:** ISC License; MIT License for the Feather-derived icons.
- **Full license text:** the `LICENSE` file in the upstream repository, https://github.com/lucide-icons/lucide/blob/main/LICENSE, reproduced below (the list of Feather-derived icon names is omitted here, see the upstream file).

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

The MIT License (MIT) (for the Feather-derived icons)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Attachment text extractor images (`knotebook-extractor`)

- **What they are:** the optional images `ghcr.io/sw-willie-wu/knotebook-extractor` (standard, and OCR with the `-ocr` tag), built from `apps/extractor`. They are not part of the app image, and nothing in them is loaded by the web app or the server. The extractor's own code is MIT-licensed like the rest of Knotebook.
- **Base image:** the Docker Official Image `python:3.12-slim-trixie` (Debian and CPython 3.12). Its packages carry their own licenses, which are not repeated here.
- **Python packages:** installed from `apps/extractor/uv.lock` into `/opt/venv`, at the versions below (the lock file decides; this list was taken from it). Each package's license file, with its copyright notice, is in the image under `/opt/venv/lib/python3.12/site-packages/`, in the package's `<name>-<version>.dist-info/` folder (in most, in its `licenses/` folder; the folder uses the normalized name, such as `python_pptx-1.0.2.dist-info` or `typing_extensions-4.16.0.dist-info`). onnxruntime's is in its package folder instead, as `onnxruntime/LICENSE`. `cobble`, `magika` and `markitdown` ship none: the texts for `cobble` and `markitdown` follow below, and where to find the Apache License for `magika` is under **Apache-2.0 text**. `apps/extractor/scripts/check_licenses.py` fails CI on a package with a GPL-family or unknown license, and on a native library bundled in a wheel that it doesn't list.

| Package | Version | License | Images |
|---|---|---|---|
| `beautifulsoup4` | 4.15.0 | MIT | both |
| `certifi` | 2026.11.20 | MPL-2.0 | both |
| `charset-normalizer` | 3.5.3 | MIT | both |
| `click` | 8.5.1 | BSD-3-Clause | both |
| `cobble` | 0.1.4 | BSD-2-Clause (the wheel has no license file; see below) | both |
| `defusedxml` | 0.7.1 | PSF-2.0 | both |
| `et-xmlfile` | 2.0.0 | MIT | both |
| `flatbuffers` | 26.12.11 | Apache-2.0 | both |
| `idna` | 3.22 | BSD-3-Clause | both |
| `lxml` | 6.2.1 | BSD-3-Clause, with the libraries listed in its `LICENSES.txt` | both |
| `magika` | 1.0.3 | Apache-2.0 (the wheel has no license file; see below) | both |
| `mammoth` | 1.13.1 | BSD-2-Clause | both |
| `markdownify` | 1.2.4 | MIT | both |
| `markitdown` | 0.1.10 | MIT (the wheel has no license file; see below) | both |
| `numpy` | 2.5.5 | BSD-3-Clause AND 0BSD AND MIT AND Zlib AND CC0-1.0, with OpenBLAS bundled (see the next table) | both |
| `onnxruntime` | 1.32.0 | MIT, with the components in `onnxruntime/ThirdPartyNotices.txt` | both |
| `openpyxl` | 3.1.5 | MIT | both |
| `packaging` | 26.4 | Apache-2.0 OR BSD-2-Clause | both |
| `pillow` | 13.0.0 | MIT-CMU, with the libraries in the next table | both |
| `protobuf` | 7.37.1 | BSD-3-Clause | both |
| `pypdfium2` | 5.16.0 | BSD-3-Clause AND Apache-2.0, with PDFium and the components in its `BUILD_LICENSES/` | both |
| `python-pptx` | 1.0.2 | MIT | both |
| `requests` | 2.34.2 | Apache-2.0, with a `NOTICE` file | both |
| `soupsieve` | 4.1.6 | MIT | both |
| `typing-extensions` | 4.16.0 | PSF-2.0 | both |
| `urllib3` | 2.8.1 | MIT | both |
| `xlsxwriter` | 3.3.7 | BSD-2-Clause | both |
| `colorlog` | 6.12.0 | MIT | OCR |
| `omegaconf` | 2.4.0 | BSD-3-Clause, with the ANTLR 4 runtime license in its `licenses/ATTRIBUTION/` | OCR |
| `opencv-python-headless` | 5.1.0.95 | Apache-2.0, with the libraries in its `LICENSE-3RD-PARTY.txt` (see the next table) | OCR |
| `pyclipper` | 1.4.0 | MIT | OCR |
| `PyYAML` | 6.0.5 | MIT | OCR |
| `rapidocr` | 3.10.1 | Apache-2.0, code and models (see below) | OCR |
| `shapely` | 2.2.0 | BSD-3-Clause, with GEOS bundled (see the next table) | OCR |
| `six` | 1.17.0 | MIT | OCR |
| `tqdm` | 4.70.2 | MPL-2.0 AND MIT | OCR |

**Native libraries inside the wheels.** Some wheels carry compiled libraries of other projects. Their license texts are in the files named here, inside the image under the same `site-packages` folder.

| Libraries | In | License | License text |
|---|---|---|---|
| OpenBLAS, LAPACK and LAPACKE (`numpy.libs/libscipy_openblas64_*.so`), with libgfortran linked in | `numpy`, both images | BSD-3-Clause (OpenBLAS, LAPACKE), BSD-3-Clause-Open-MPI (LAPACK), GPL-3.0-or-later WITH GCC-exception-3.1 (libgfortran) | `numpy-2.5.5.dist-info/licenses/LICENSE.txt`; LAPACKE below |
| onnxruntime (`onnxruntime/capi/`), with Eigen, Mbed TLS and the other components it lists | `onnxruntime`, both images | MIT; Eigen MPL-2.0; Mbed TLS Apache-2.0 OR GPL-2.0-or-later, used under Apache-2.0 | `onnxruntime/LICENSE` and `onnxruntime/ThirdPartyNotices.txt` |
| PDFium (`pypdfium2_raw/libpdfium.so`), with the components it lists, among them libyuv | `pypdfium2`, both images | BSD-3-Clause AND Apache-2.0, and the components' licenses | `pypdfium2-5.16.0.dist-info/licenses/`; the libyuv patent grant below |
| 18 libraries in `pillow.libs/`: libaom (inside libavif), libavif, Brotli, bzip2 (inside FreeType), dav1d (inside libavif), FreeType, HarfBuzz, libjpeg-turbo, Little CMS, liblzma, OpenJPEG, libpng, libsharpyuv, libtiff, libwebp, libXau, libxcb, zstd | `pillow`, both images | permissive licenses; FreeType used under the FreeType License, zstd under BSD-3-Clause | `pillow-13.0.0.dist-info/licenses/LICENSE`; the AOM and WebM patent grants below |
| FFmpeg (`libavcodec`, `libavformat`, `libavutil`, `libswresample`, `libswscale`), with OpenSSL 1.1.1 linked into `libavformat` | `opencv-python-headless`, OCR image | LGPL-2.1-or-later (FFmpeg); OpenSSL License and SSLeay License (OpenSSL) | `opencv_python_headless-5.1.0.95.dist-info/LICENSE-3RD-PARTY.txt` |
| libaom, libavif (with libyuv), dav1d, libvpx and libpng in `opencv_python_headless.libs/` | `opencv-python-headless`, OCR image | BSD-2-Clause, BSD-3-Clause and libpng-2.0 | `opencv_python_headless-5.1.0.95.dist-info/LICENSE-3RD-PARTY.txt`; the AOM and libyuv patent grants below |
| OpenBLAS (`libopenblasp-r0`), libgfortran and libquadmath (libquadmath on amd64 only) in `opencv_python_headless.libs/` | `opencv-python-headless`, OCR image | BSD-3-Clause and BSD-3-Clause-Open-MPI (OpenBLAS), GPL-3.0-or-later WITH GCC-exception-3.1 (libgfortran), LGPL-2.1-or-later (libquadmath) | OpenBLAS and libgfortran: `numpy-2.5.5.dist-info/licenses/LICENSE.txt` (the same projects); the LGPL 2.1 text: `opencv_python_headless-5.1.0.95.dist-info/LICENSE-3RD-PARTY.txt`; LAPACKE below |
| GEOS (`shapely.libs/libgeos*.so`), with nlohmann/json and Ryu compiled in | `shapely`, OCR image | LGPL-2.1 (GEOS); MIT (nlohmann/json); Apache-2.0 OR BSL-1.0 (Ryu) | `shapely-2.2.0.dist-info/licenses/LICENSE_GEOS`; nlohmann/json and Ryu below |

**LGPL libraries and their source.** FFmpeg, libquadmath and GEOS are shipped unmodified, as the separate shared libraries the wheels contain, so they can be replaced in a derived image. Their source code: FFmpeg from https://ffmpeg.org/releases/ (the opencv-python 95 build files, https://github.com/opencv/opencv-python, name FFmpeg 9.0.2); GEOS 3.14.1 from https://download.osgeo.org/geos/geos-3.14.1.tar.bz2; libquadmath and libgfortran are part of GCC, https://gcc.gnu.org/.

**MPL-2.0 source.** Eigen is compiled into onnxruntime; onnxruntime 1.32.0 builds with Eigen 5.0.1 (commit `bc3b39870ecb690a623a3f49149a358b95c5781d`), whose source is at https://gitlab.com/libeigen/eigen. `certifi` and `tqdm` are Python, and their source is the code in the image.

**OpenSSL.** This product includes software developed by the OpenSSL Project for use in the OpenSSL Toolkit (http://www.openssl.org/). This product includes cryptographic software written by Eric Young (eay@cryptsoft.com). This product includes software written by Tim Hudson (tjh@cryptsoft.com). OpenSSL is linked into FFmpeg's `libavformat` in the OCR image; the extractor doesn't use FFmpeg.

**OCR models.** The OCR image contains the models `rapidocr` 3.10.1 ships: `PP-OCRv6_det_small.onnx`, `PP-OCRv6_rec_small.onnx` and `ch_ppocr_mobile_v2.0_cls_mobile.onnx`, converted from PaddleOCR models. The upstream model weights are copyright Baidu and/or the applicable PaddleOCR rights holders, and are licensed under the Apache License, Version 2.0; the models are used unmodified, as `rapidocr` ships them. Their provenance and SHA-256 values are in `rapidocr-3.10.1.dist-info/licenses/MODEL_LICENSES.md`.

**Apache-2.0 text.** The Apache License, Version 2.0, which `magika` has no copy of, is in the image as `pypdfium2-5.16.0.dist-info/licenses/LICENSES/Apache-2.0.txt`, and at https://www.apache.org/licenses/LICENSE-2.0.

**onnxruntime telemetry.** onnxruntime's `Privacy.md` says official builds collect telemetry by default. The images set `ORT_DISABLE_TELEMETRY=1`, and the extractor's network has no route to the internet (see [Network](docs/self-hosting.md#network)).

Texts the wheels don't include follow.

### cobble (BSD-2-Clause)

`cobble` 0.1.4 by Michael Williamson (https://github.com/mwilliamson/python-cobble). Its package metadata names the 2-Clause BSD License, and neither the wheel nor the repository has a license file, so this is the standard text of that license, without a copyright line of its own.

```text
Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice,
   this list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
POSSIBILITY OF SUCH DAMAGE.
```

### markitdown (MIT)

From https://github.com/microsoft/markitdown/blob/main/LICENSE.

```text
MIT License

Copyright (c) Microsoft Corporation.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE
```

### LAPACKE (BSD-3-Clause)

LAPACKE is part of the OpenBLAS builds in `numpy.libs/` and in `opencv_python_headless.libs/`; this is LAPACKE's license.

```text
Copyright (c) 2012, Intel Corp.
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

  * Redistributions of source code must retain the above copyright notice,
    this list of conditions and the following disclaimer.
  * Redistributions in binary form must reproduce the above copyright
    notice, this list of conditions and the following disclaimer in the
    documentation and/or other materials provided with the distribution.
  * Neither the name of Intel Corporation nor the names of its contributors
    may be used to endorse or promote products derived from this software
    without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE
ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE
LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR
CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF
SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN
CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE)
ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF
THE POSSIBILITY OF SUCH DAMAGE.
```

### AOM Patent License 1.0 (libaom)

libaom is in `opencv_python_headless.libs/` and, inside libavif, in `pillow.libs/`; from libaom's `PATENTS` file.

```text
Alliance for Open Media Patent License 1.0

1. License Terms.

1.1. Patent License. Subject to the terms and conditions of this License, each
     Licensor, on behalf of itself and successors in interest and assigns,
     grants Licensee a non-sublicensable, perpetual, worldwide, non-exclusive,
     no-charge, royalty-free, irrevocable (except as expressly stated in this
     License) patent license to its Necessary Claims to make, use, sell, offer
     for sale, import or distribute any Implementation.

1.2. Conditions.

1.2.1. Availability. As a condition to the grant of rights to Licensee to make,
       sell, offer for sale, import or distribute an Implementation under
       Section 1.1, Licensee must make its Necessary Claims available under
       this License, and must reproduce this License with any Implementation
       as follows:

       a. For distribution in source code, by including this License in the
          root directory of the source code with its Implementation.

       b. For distribution in any other form (including binary, object form,
          and/or hardware description code (e.g., HDL, RTL, Gate Level Netlist,
          GDSII, etc.)), by including this License in the documentation, legal
          notices, and/or other written materials provided with the
          Implementation.

1.2.2. Additional Conditions. This license is directly from Licensor to
       Licensee.  Licensee acknowledges as a condition of benefiting from it
       that no rights from Licensor are received from suppliers, distributors,
       or otherwise in connection with this License.

1.3. Defensive Termination. If any Licensee, its Affiliates, or its agents
     initiates patent litigation or files, maintains, or voluntarily
     participates in a lawsuit against another entity or any person asserting
     that any Implementation infringes Necessary Claims, any patent licenses
     granted under this License directly to the Licensee are immediately
     terminated as of the date of the initiation of action unless 1) that suit
     was in response to a corresponding suit regarding an Implementation first
     brought against an initiating entity, or 2) that suit was brought to
     enforce the terms of this License (including intervention in a third-party
     action by a Licensee).

1.4. Disclaimers. The Reference Implementation and Specification are provided
     "AS IS" and without warranty. The entire risk as to implementing or
     otherwise using the Reference Implementation or Specification is assumed
     by the implementer and user. Licensor expressly disclaims any warranties
     (express, implied, or otherwise), including implied warranties of
     merchantability, non-infringement, fitness for a particular purpose, or
     title, related to the material. IN NO EVENT WILL LICENSOR BE LIABLE TO
     ANY OTHER PARTY FOR LOST PROFITS OR ANY FORM OF INDIRECT, SPECIAL,
     INCIDENTAL, OR CONSEQUENTIAL DAMAGES OF ANY CHARACTER FROM ANY CAUSES OF
     ACTION OF ANY KIND WITH RESPECT TO THIS LICENSE, WHETHER BASED ON BREACH
     OF CONTRACT, TORT (INCLUDING NEGLIGENCE), OR OTHERWISE, AND WHETHER OR
     NOT THE OTHER PARTY HAS BEEN ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

2. Definitions.

2.1. Affiliate.  "Affiliate" means an entity that directly or indirectly
     Controls, is Controlled by, or is under common Control of that party.

2.2. Control. "Control" means direct or indirect control of more than 50% of
     the voting power to elect directors of that corporation, or for any other
     entity, the power to direct management of such entity.

2.3. Decoder.  "Decoder" means any decoder that conforms fully with all
     non-optional portions of the Specification.

2.4. Encoder.  "Encoder" means any encoder that produces a bitstream that can
     be decoded by a Decoder only to the extent it produces such a bitstream.

2.5. Final Deliverable.  "Final Deliverable" means the final version of a
     deliverable approved by the Alliance for Open Media as a Final
     Deliverable.

2.6. Implementation.  "Implementation" means any implementation, including the
     Reference Implementation, that is an Encoder and/or a Decoder. An
     Implementation also includes components of an Implementation only to the
     extent they are used as part of an Implementation.

2.7. License. "License" means this license.

2.8. Licensee. "Licensee" means any person or entity who exercises patent
     rights granted under this License.

2.9. Licensor.  "Licensor" means (i) any Licensee that makes, sells, offers
     for sale, imports or distributes any Implementation, or (ii) a person
     or entity that has a licensing obligation to the Implementation as a
     result of its membership and/or participation in the Alliance for Open
     Media working group that developed the Specification.

2.10. Necessary Claims.  "Necessary Claims" means all claims of patents or
      patent applications, (a) that currently or at any time in the future,
      are owned or controlled by the Licensor, and (b) (i) would be an
      Essential Claim as defined by the W3C Policy as of February 5, 2004
      (https://www.w3.org/Consortium/Patent-Policy-20040205/#def-essential)
      as if the Specification was a W3C Recommendation; or (ii) are infringed
      by the Reference Implementation.

2.11. Reference Implementation. "Reference Implementation" means an Encoder
      and/or Decoder released by the Alliance for Open Media as a Final
      Deliverable.

2.12. Specification. "Specification" means the specification designated by
      the Alliance for Open Media as a Final Deliverable for which this
      License was issued.
```

### libyuv: Additional IP Rights Grant (Patents)

libyuv is inside PDFium (`pypdfium2`) and inside libavif in `opencv_python_headless.libs/`; from libyuv's `PATENTS` file.

```text
Additional IP Rights Grant (Patents)

"This implementation" means the copyrightable works distributed by
Google as part of the LibYuv code package.

Google hereby grants to you a perpetual, worldwide, non-exclusive,
no-charge, irrevocable (except as stated in this section) patent
license to make, have made, use, offer to sell, sell, import,
transfer, and otherwise run, modify and propagate the contents of this
implementation of the LibYuv code package, where such license applies
only to those patent claims, both currently owned by Google and
acquired in the future, licensable by Google that are necessarily
infringed by this implementation of the LibYuv code package. This
grant does not include claims that would be infringed only as a
consequence of further modification of this implementation. If you or
your agent or exclusive licensee institute or order or agree to the
institution of patent litigation against any entity (including a
cross-claim or counterclaim in a lawsuit) alleging that this
implementation of the LibYuv code package or any code incorporated
within this implementation of the LibYuv code package constitutes
direct or contributory patent infringement, or inducement of patent
infringement, then any patent rights granted to you under this License
for this implementation of the LibYuv code package shall terminate as
of the date such litigation is filed.
```

### WebM Project: Additional IP Rights Grant (Patents) (libwebp, libsharpyuv)

libwebp and libsharpyuv are in `pillow.libs/`; from libwebp's `PATENTS` file.

```text
Additional IP Rights Grant (Patents)
------------------------------------

"These implementations" means the copyrightable works that implement the WebM
codecs distributed by Google as part of the WebM Project.

Google hereby grants to you a perpetual, worldwide, non-exclusive, no-charge,
royalty-free, irrevocable (except as stated in this section) patent license to
make, have made, use, offer to sell, sell, import, transfer, and otherwise
run, modify and propagate the contents of these implementations of WebM, where
such license applies only to those patent claims, both currently owned by
Google and acquired in the future, licensable by Google that are necessarily
infringed by these implementations of WebM. This grant does not include claims
that would be infringed only as a consequence of further modification of these
implementations. If you or your agent or exclusive licensee institute or order
or agree to the institution of patent litigation or any other patent
enforcement activity against any entity (including a cross-claim or
counterclaim in a lawsuit) alleging that any of these implementations of WebM
or any code incorporated within any of these implementations of WebM
constitute direct or contributory patent infringement, or inducement of
patent infringement, then any patent rights granted to you under this License
for these implementations of WebM shall terminate as of the date such
litigation is filed.
```

### nlohmann/json (MIT)

Compiled into GEOS in `shapely.libs/`; from nlohmann/json's `LICENSE.MIT`.

```text
MIT License 

Copyright (c) 2013-2022 Niels Lohmann

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Ryu (Boost Software License 1.0)

Compiled into GEOS in `shapely.libs/`. Ryu is available under Apache-2.0 or the Boost Software License 1.0; this is the latter, from Ryu's `LICENSE-Boost`.

```text
Boost Software License - Version 1.0 - August 17th, 2003

Permission is hereby granted, free of charge, to any person or organization
obtaining a copy of the software and accompanying documentation covered by
this license (the "Software") to use, reproduce, display, distribute,
execute, and transmit the Software, and to prepare derivative works of the
Software, and to permit third-parties to whom the Software is furnished to
do so, all subject to the following:

The copyright notices in the Software and this entire statement, including
the above license grant, this restriction and the following disclaimer,
must be included in all copies of the Software, in whole or in part, and
all derivative works of the Software, unless such copies or derivative
works are solely in the form of machine-executable object code generated by
a source language processor.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE, TITLE AND NON-INFRINGEMENT. IN NO EVENT
SHALL THE COPYRIGHT HOLDERS OR ANYONE DISTRIBUTING THE SOFTWARE BE LIABLE
FOR ANY DAMAGES OR OTHER LIABILITY, WHETHER IN CONTRACT, TORT OR OTHERWISE,
ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
```

## Document exporter images (`knotebook-exporter`)

- **What they are:** the optional images `ghcr.io/sw-willie-wu/knotebook-exporter` (standard for Word `.docx`, and PDF with the `-pdf` tag), built from `apps/exporter`. They are not part of the app image, and nothing in them is loaded by the web app or the server. The exporter's own code is MIT-licensed like the rest of Knotebook.
- **Base image:** the Docker Official Image `python:3.12-slim-trixie` (Debian and CPython 3.12). Its packages carry their own licenses, which are not repeated here.
- **Python packages:** installed from `apps/exporter/uv.lock` into `/opt/venv`, at the versions below (the lock file decides; this list was taken from it). Each package's license file, with its copyright notice, is in the image under `/opt/venv/lib/python3.12/site-packages/`, in the package's `<name>-<version>.dist-info/` folder. `apps/exporter/scripts/check_licenses.py` fails CI on a package with a GPL-family or unknown license.

| Package | Version | License | Images |
|---|---|---|---|
| `lxml` | 6.2.1 | BSD-3-Clause, with the libraries listed in its `LICENSES.txt` | both |
| `pillow` | 13.0.0 | MIT-CMU, with the same `pillow.libs/` native libraries listed under `knotebook-extractor` above (including the AOM and WebM patent grants below) | both |
| `python-docx` | 1.2.0 | MIT | both |
| `typing-extensions` | 4.16.0 | PSF-2.0 | both |

- **Additional system packages in the `-pdf` image:** installed from Debian Trixie repositories (`apt-get install`):
  - `chromium`: BSD-3-Clause and component licenses; license and copyright notices are shipped in the image under `/usr/share/doc/chromium/copyright`.
  - `fonts-noto-cjk` and `fonts-noto-color-emoji`: SIL Open Font License 1.1 and Apache-2.0; license files are shipped in the image under `/usr/share/doc/fonts-noto-cjk/copyright` and `/usr/share/doc/fonts-noto-color-emoji/copyright`.
