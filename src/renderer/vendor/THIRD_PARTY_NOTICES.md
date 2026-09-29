# Renderer third-party resources

These fixed-version browser resources are copied from npm packages during `npm run build` and shipped in `dist/renderer/vendor`.

| Resource            | Package        | Version                        | License      | Source                                     |
| ------------------- | -------------- | ------------------------------ | ------------ | ------------------------------------------ |
| Icons               | `lucide`       | 1.8.0                          | ISC          | https://www.npmjs.com/package/lucide       |
| Markdown            | `marked`       | 9.1.6                          | MIT          | https://www.npmjs.com/package/marked       |
| Syntax highlighting | `highlight.js` | 11.9.0 (all bundled languages) | BSD-3-Clause | https://www.npmjs.com/package/highlight.js |

The corresponding license texts are distributed beside the assets in `vendor/licenses/`. `highlight.min.js` is bundled by pinned `esbuild` from the npm package's `highlight.js` package entry. Fonts use operating-system fallback stacks and are not downloaded or redistributed.
