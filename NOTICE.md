# NOTICE

This file records attribution that the licences of our dependencies and
upstream projects legally require us to reproduce. It is not a full dependency
list — see [THIRD_PARTY.md](THIRD_PARTY.md) for that, and [CREDITS.md](CREDITS.md)
for acknowledgements.

<!-- hand-authored: do not regenerate this section -->
## What the container image redistributes

The image built by the repository's Dockerfile carries other projects' programs.
The last column of the table says where each licence text is in the image. Only
licence texts are in backquotes there, each written as one of these:

- the name of a file in `/opt/toolchains/licenses`, which the Dockerfile writes
  there or copies from `docker/licenses/`;
- the `LICENSE` of Node.js or of npm under `/usr/local`, in the Node.js row;
- `/usr/share/doc/<package>/copyright`, in the Debian row, where a package
  named in full must be one the Dockerfile installs;
- `LICENSE`, the one beside Apalache, in Apalache's row;
- `Apache-2.0`, `CC0-1.0`, `GPL-2`, `GPL-3`, `LGPL-2.1`, `LGPL-3` or
  `MPL-2.0` in `/usr/share/common-licenses`, by its full path, in a row whose
  middle column names that licence.

| Program | Licence | Where its text is |
| --- | --- | --- |
| Quint 0.34.0 and its Rust evaluator 0.8.0 | Apache-2.0 | `Apache-2.0.txt`; the releases carry none, so it is the copy in Apalache's jar |
| Rust crates compiled into the Quint Rust evaluator | each its own | not yet in the image |
| Deno 2.9.8, the runtime in Quint's binary | MIT | not yet in the image |
| rusty_v8 150.4.0, in Quint's binary | MIT | not yet in the image |
| V8 15.0.245.2, in Quint's binary | BSD-3-Clause | not yet in the image |
| Libraries built into V8, among them ICU, Abseil, libc++, libc++abi, llvm-libc, simdutf, dragonbox, fast_float, fdlibm and glibc's maths code | each its own, glibc's LGPL-2.1 | not yet in the image |
| Other Rust crates and C libraries compiled into Quint's binary, among them SQLite, AWS-LC, zstd, nghttp2 and libffi | each its own | not yet in the image |
| The npm packages @sweet-monads/either and maybe 3.2.0 and @types/lodash.clonedeep 4.5.0, in Quint's binary without a licence text (the other packages there carry theirs) | MIT | not yet in the image |
| Apalache 0.62.4, and the Java libraries whose texts are in its jar, among them Scala, Scalaz, Apache Commons, Guice, Jackson, SLF4J and JLine | Apache-2.0, and each library's own | `LICENSE` beside Apalache under /opt/toolchains/cache; the libraries' inside apalache.jar |
| The NOTICE file of Apalache 0.62.4 | Apache-2.0 | not yet in the image |
| TLC, inside Apalache | MIT | `TLC-MIT.txt`, from apalache.jar |
| Z3, inside Apalache and Dafny | MIT | not yet in the image |
| cvc5 1.3.4 in apalache.jar, with the GMP, LibPoly, CaDiCaL and MiniSat built into it | BSD-3-Clause and MIT; GMP and LibPoly LGPL-3.0, which builds on GPL-3.0 | not yet in the image |
| zstd-jni 1.5.7-8 and the zstd in it, in apalache.jar | BSD-2-Clause and BSD-3-Clause | not yet in the image |
| logback 1.5.32, in apalache.jar | EPL-2.0 or LGPL-2.1 | not yet in the image |
| Netty 4.1.110 and Jetty 12.1.10, in apalache.jar, with their notices | Apache-2.0; Jetty: EPL-2.0 or Apache-2.0 | not yet in the image |
| The other libraries in apalache.jar whose texts are not in it, among them Guava, protobuf, gRPC, Gson, LSP4J, Kiama, JavaMail, ZIO, ScalaPB, uPickle, z3-turnkey and the Microsoft C++ runtime beside Z3's Windows libraries | each its own | not yet in the image |
| .NET 8 runtime, inside Dafny (amd64 only) | MIT | `dotnet-runtime-MIT.txt` |
| The third-party notices of that .NET runtime (amd64 only) | each its own | not yet in the image |
| Dafny 4.11.0, with its notices, and Boogie (amd64 only) | MIT | not yet in the image |
| The other .NET packages in Dafny, among them OmniSharp, MediatR, Newtonsoft.Json, Serilog, NJsonSchema, Nerdbank.Streams and Tomlyn (amd64 only) | each its own | not yet in the image |
| Bombadil 0.8.0 | MIT | not yet in the image |
| Rust crates and C libraries compiled into Bombadil, among them Boa, Oxc, Tokio, rustls and AWS-LC | each its own | not yet in the image |
| Manrope, JetBrains Mono and Archivo Black, the console's fonts | OFL-1.1 | not yet in the image |
| Node.js, npm, Corepack, Yarn 1 and the store's npm dependencies | MIT and others | `/usr/local/LICENSE`, and each package's folder, but for what the next two rows list |
| The packages inside npm 10.9.9 that have no licence file: @npmcli/agent, @sigstore/verify, eastasianwidth, err-code, imurmurhash, spdx-exceptions and spdx-license-ids | ISC, Apache-2.0, MIT, CC-BY-3.0 and CC0-1.0 | not yet in the image |
| The libraries bundled into the scripts of Yarn 1.22.22 and Corepack 0.36.0, among them clipanion, debug and semver, most without their licence texts | each its own | not yet in the image |
| Debian bookworm packages, git among them | each its own, some GPL | `/usr/share/doc/<package>/copyright` |

Add each text marked as not yet in the image to `docker/licenses/`, name the file
in backquotes in its row and take the mark out once the row has all its texts.
`.github/workflows/publish-image.yml` publishes nothing while a row names no
licence text, still says one is not yet in the image, or names one the image
would not have.

The table lists what has been found so far, and is not proven complete: the Rust
crates and C libraries in the binaries, the Java libraries in apalache.jar and
the .NET packages in Dafny still have to be listed in full. Before the first
publish, check too what the LGPL parts of cvc5 and V8 ask beyond their texts.
<!-- end hand-authored -->

<!-- hand-authored: do not regenerate this section -->
## What the local distributions redistribute

In a checkout, `scripts/package-distributions.sh` builds the native macOS bundle,
the macOS desktop app and the context for the image in `packaging/Dockerfile`.
They carry:

- **Node.js.** The bundle and the app hold the official macOS binary of Node.js,
  with its licence, and those of the libraries in it, at `runtime/LICENSE`. The
  image takes Node.js from the official `node` image, with its licence at
  `/usr/local/LICENSE`, and Debian packages with theirs under `/usr/share/doc`.
- **npm packages.** The production dependencies in `package-lock.json`
  (mcp-remote, effect, smol-toml, yaml and what they depend on), each in its own
  folder under `node_modules` with the licence text it ships. Two ship no licence
  file: cookie-signature 1.0.7 (MIT, Copyright (c) 2012 LearnBoost; its
  Readme.md has the text) and strict-url-sanitise 0.0.1 (MIT by Glen Maddern, as
  its package.json declares).
- **Fonts.** Manrope, JetBrains Mono and Archivo Black, under the SIL Open Font
  License 1.1, with each one's text beside it in `web/assets/ci-common/fonts`.
- **Rust crates**, in the desktop app. `LICENSES-rust.txt` in the app lists each
  one, its licence, where its source is and the licence texts it ships.
<!-- end hand-authored -->

## Copyleft and reciprocal-licence dependencies

None. Every third-party dependency in this repository is under a permissive
licence (MIT, Apache-2.0, ISC, BSD or similar).

## First-party code

Except as noted above, the contents of this repository are
Copyright © LifeScope INC, DBA Companion Intelligence (<https://ci.computer>),
licensed under the terms in [LICENSE](LICENSE).

---

_Generated by [`scripts/generate-attribution.mjs`](https://github.com/companionintelligence/CI-Engineering/blob/main/scripts/generate-attribution.mjs) for `CI-Agent-Sync`. Regenerate rather than editing generated sections by hand._
