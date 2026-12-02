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

## Vercel and the clip worker

Vercel serves the app and its small API routes. Video cutting runs in the separate Render service defined by `render.yaml`; the browser uploads the source directly to that worker, so large video files do not pass through Vercel.

Configure `DOWNLOADER_URL` and `DOWNLOADER_TOKEN` in Vercel. Set the same `DOWNLOADER_TOKEN` on Render, and set Render's `CLIP_APP_ORIGINS` to the exact Vercel production origin (plus any preview origins you use). Deploy the Render service from the `render-downloader` branch with `downloader/` as its root directory.

The worker holds each source in temporary local storage, removes it after the planned clips finish, and expires abandoned sessions after 30 minutes. Clip output is returned directly to the browser; it is uploaded to R2 only when sent to Buffer. The Render free plan may sleep between requests, so the first worker request can have a cold-start delay.
