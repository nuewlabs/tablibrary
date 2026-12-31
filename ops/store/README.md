# Demo media

Build the release binary on macOS and set `TABLIBRARY_CHROMIUM` to the Chrome
for Testing executable. The capture scripts use isolated data directories and
browser profiles.

```sh
cargo build --locked --release --manifest-path apps/tablibrary/Cargo.toml
deno run --allow-read --allow-write --allow-run --allow-env --allow-net=127.0.0.1 \
  ops/store/capture-screenshots.mjs
deno run --allow-read --allow-write --allow-run --allow-env --allow-sys \
  --allow-net=127.0.0.1 ops/store/capture-extension-demo.mjs /path/to/media-output --record
```

The dashboard capture script writes light and dark hero images, search, Markdown
notes, AI review, the Open Graph card, and the store promo tile to `assets/`.
The extension capture script writes the popup and Local Vault screenshots and,
with `--record`, two WebM chapters of the bulk-save workflow.

The popup image and video chapter show the running extension's popup document
over a synthetic HTTPS page, not the Chrome toolbar. The dashboard capture shows
a synthetic Local Vault login without revealing its password.

The Pages site uses the wide light and dark dashboards, four high-resolution
screenshots, and the two MP4 demos in `assets/`. `ops/site/prepare-pages.mjs`
stages them with the site build. The `.shot-*` rules in `site/assets/site.css`
crop the four screenshots, so check those crops after a new capture.

Use a full FFmpeg build to join the chapters and export an animated preview:

```sh
ffmpeg -i bulk-offload-extension.webm -i bulk-offload-dashboard.webm \
  -filter_complex '[0:v][1:v]concat=n=2:v=1:a=0' \
  -c:v libx264 -pix_fmt yuv420p -movflags +faststart bulk-tab-offload.mp4
ffmpeg -i bulk-tab-offload.mp4 -vf 'fps=10,scale=800:-2' \
  -c:v libwebp_anim -quality 80 -loop 0 bulk-tab-offload.webp
```
