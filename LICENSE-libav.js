This extension vendors a prebuilt copy of libav.js (specifically the
@libav.js/variant-webcodecs distribution) under /vendor/libav.

  Project:   libav.js
  Author:    Yahweasel
  Source:    https://github.com/Yahweasel/libav.js
  npm:       https://www.npmjs.com/package/@libav.js/variant-webcodecs
  Version vendored: 6.9.8 (build tag 6.9.8.1-webcodecs)
  License:   GNU Lesser General Public License v2.1 (LGPL-2.1)

libav.js's own thin wrapper code is released under the 0BSD license; the
compiled FFmpeg/libav libraries it bundles (libavformat, libavcodec,
libavfilter, libavutil, libswresample) retain their original LGPL-2.1
licensing, and the combined build published to npm is distributed under
LGPL-2.1 (see the package's own package.json `license` field).

Per LGPL-2.1 §6, distributing this extension with the unmodified libav.js
object code vendored under /vendor/libav satisfies the "work that uses the
Library" provisions as long as:
  - The full LGPL-2.1 license text accompanies the distribution.
  - This attribution/version notice is preserved.
  - Recipients are able to obtain the corresponding source for the exact
    libav.js build vendored (the source is public at the repository above;
    this project does not modify libav.js's source, only consumes its
    published npm build as-is).

BEFORE PUBLISHING TO THE CHROME WEB STORE: replace this notice's summary
with the full, verbatim LGPL-2.1 license text (canonical copy:
https://www.gnu.org/licenses/old-licenses/lgpl-2.1.txt). It's omitted here
only to avoid reproducing a multi-page legal document as generated
boilerplate — ship the real text before distributing this extension.

No modifications have been made to libav.js's source or its published
build output; it is vendored verbatim as downloaded from npm.
