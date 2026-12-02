# FBClipper

FBClipper prepares vertical video clips with burned-in titles and can send them to Buffer.

## Run locally

```sh
npm install
npm run dev
```

Check changes with:

```sh
npm run build
npm test
```

## Deployment and video processing

Vercel serves the app and its small API routes. Uploaded local videos are processed in the browser with WebCodecs, so the source is not uploaded to Render for clip creation. Use Chrome, Edge, or Safari 16.4+ with video encoding support.

The Render service defined by `render.yaml` is still used by the YouTube download API. Configure `DOWNLOADER_URL` and `DOWNLOADER_TOKEN` in Vercel, and set the same `DOWNLOADER_TOKEN` on Render. Deploy the Render service from the `render-downloader` branch with `downloader/` as its root directory.

The Render free plan may sleep between requests, so the first YouTube download can have a cold-start delay.
