# Third-party materials and license scope

The MIT-0 license in this project applies to original project materials
that the project is entitled to license. It does not change the terms of
third-party materials or grant rights in them.

- BeerJSON schemas under `schemas/vendor/beerjson/` retain their upstream
  MIT license. See [LICENSE](schemas/vendor/beerjson/LICENSE) and
  [UPSTREAM.md](schemas/vendor/beerjson/UPSTREAM.md). This also applies to
  upstream material reproduced in generated models.
- Bundled frontend dependencies retain their respective licenses; see
  `frontend/THIRD-PARTY-LICENSES.md` in the release archive.
- Third-party material in the BJCP style catalog
  (`data/bjcp-2021.json`) and related translations is not relicensed under
  MIT-0. The existing source and copyright references remain in place.
  The status of redistribution rights for this external data source is
  to be reviewed separately; this notice is not a grant or confirmation
  of those rights.

Other third-party material, if present, remains subject to its applicable
terms.

## Report chart dependencies

ApexCharts.js 8.10.0 supplies the `line` entry (line, stepline and scatter)
and the read-only `features/annotations` module, with shared Apex Commons
runtime code inside the upstream build. See the [Apex Commons package
notice](https://www.npmjs.com/package/apex-commons/v/0.11.1). The release archive carries the
ApexCharts package notice in `frontend/THIRD-PARTY-LICENSES.md`. These
components remain under the [Apex license](https://apexcharts.com/license/)
and [Terms of Use](https://apexcharts.com/legal/terms/). This public, free
project uses the Open-Source Project Exception for redistribution. End
users' own use remains subject to the applicable Apex license. This
integration uses Community features without Premium modules or keys.

### MIT notices embedded in ApexCharts

- `@yr/monotone-cubic-spline` — Copyright (c) 2015 yr.no
- `svg.pathmorphing.js` — Copyright (c) 2014 Fuzzy

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

### SVG path rounding

Copyright (C) 2014 Yona Appletree. ApexCharts includes the SVG path
rounding function under the Apache License, Version 2.0. See
[Apache-2.0.txt](licenses/Apache-2.0.txt) for the license text.

## Historical water profile photographs

The following photographs are packaged in the card. Each has been cropped,
reduced in size, and re-encoded as WebP. Their licenses apply independently
of the project license.

| File | Photograph and source | Author | License | Wikipedia article |
| --- | --- | --- | --- | --- |
| `pilsen.webp` | [Great Synagogue, Plzeň](https://commons.wikimedia.org/wiki/File:Great_Synagogue_in_Pilsen-2010.jpg) | Tamorlan | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | [Plzeň](https://en.wikipedia.org/wiki/Plze%C5%88) |
| `burton_historic.webp` | [Market Hall, Burton upon Trent](https://commons.wikimedia.org/wiki/File:Market_Hall,_Burton_upon_Trent_01.jpg) | HJ Mitchell | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | — |
| `london.webp` | [Houses of Parliament, London](https://commons.wikimedia.org/wiki/File:Houses_of_Parliament_in_2022_%28cropped%29.jpg) | Terry Ott (photograph), Cakelot1 (source crop) | [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/) | [London](https://en.wikipedia.org/wiki/London) |
| `dublin.webp` | [O’Connell Bridge, Dublin](https://commons.wikimedia.org/wiki/File:O%27Connell_Bridge_%2825748548914%29.jpg) | Charles Nadeau | [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/) | [Dublin](https://en.wikipedia.org/wiki/Dublin) |
| `munich.webp` | [Nymphenburg Palace, Munich](https://commons.wikimedia.org/wiki/File:Schloss_Nymphenburg_M%C3%BCnich.jpg) | Pixelteufel | [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/) | [Munich](https://en.wikipedia.org/wiki/Munich) |
| `edinburgh.webp` | [Edinburgh Castle from Prince's Street](https://commons.wikimedia.org/wiki/File:Edinburgh_Castle_from_Prince%27s_Street.jpg) | Jdforrester (James D. Forrester) | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | — |
| `dortmund_historic.webp` | [Old Port Authority, Dortmund](https://commons.wikimedia.org/wiki/File:Dortmund_-_Altes_Hafenamt_-_Flickr_-_Rutger_van_der_Maar.jpg) | Rutger van der Maar | [CC BY 2.0](https://creativecommons.org/licenses/by/2.0/) | — |
| `vienna.webp` | [Karlskirche, Vienna](https://commons.wikimedia.org/wiki/File:Karlskirche_Wien_September_2016.jpg) | Felix König | [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/) | [Vienna](https://en.wikipedia.org/wiki/Vienna) |

## Hop variety catalog

`data/hops.json` contains adapted data from **Listehoublon.fr / HOPSTOCK**,
licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The [official JSON resource](https://www.data.gouv.fr/api/1/datasets/r/74e8a983-b002-4072-8549-e94bb695bf1f)
is published by [Listehoublon.fr](https://listehoublon.fr/). The bundled export
was produced on 2026-12-26T04:10:00+00:00. Its content was last updated on
2026-11-19T12:30:00Z.

The adaptation selects and sorts fields, classifies acid measurements, and
converts explicit alpha-acid retention to loss. Codes and selected aliases
were checked against IHGC 2026 for identity. Source warnings and storage
descriptions are retained. The catalog records the exact input hashes and URLs.

## BJCP Mead 2026

`data/bjcp-mead-2026.json` references the
[official BJCP Mead Style Guidelines, 2026 edition](https://www.bjcp.org/wp-content/uploads/2026/08/2026_Guidelines_Mead-final.pdf),
authored by Gordon Strong with Kristen England and Michael Wilcox.
Copyright © 2026, Beer Judge Certification Program, Inc. BJCP material is
outside the project's MIT-0 grant. The catalog contains style identifiers,
short English names, independently written Russian names and numerical
parameters. FG by sweetness and ABV by strength come from the introduction.
The Polish Mead table supplies variety-specific data, with OG limited to
versions without fruit.

Permission status is pending under the
[BJCP application use policy](https://www.bjcp.org/faq/i-want-to-use-your-style-guidelines-can-i/).
