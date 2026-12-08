# FBClipper

FBClipper prepares vertical video clips with burned-in titles and can send them to Buffer or upload them directly to YouTube.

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

## Direct YouTube uploads

The app uses the official [YouTube Data API `videos.insert`](https://developers.google.com/youtube/v3/docs/videos/insert) resumable upload flow. YouTube uploads do not pass through Buffer. You can upload clips as private, unlisted, or public; setting a start time schedules them privately until YouTube publishes them.

### Google and Vercel setup

1. In Google Cloud Console, create/select a project and enable **YouTube Data API v3**.
2. Configure the OAuth consent screen for a Google account that manages the channel. Add that email as a test user while the app is in Testing. Set the privacy policy URL to `https://fbclipper.vercel.app/privacy.html`; deploy the policy page before submitting the URL.
3. Create a **Web application** OAuth client. Add the deployed site origin under Authorized JavaScript origins and `<APP_ORIGIN>/api/auth/callback` under Authorized redirect URIs. For local development, use `http://localhost:5173` and `http://localhost:5173/api/auth/callback`.
4. The encrypted YouTube refresh token uses the existing `R2_BUCKET_NAME` by default, so no additional bucket is required. The stored object is ciphertext protected by `YOUTUBE_TOKEN_ENCRYPTION_KEY`; it is not the raw refresh token. For extra isolation, you can optionally create a separate private bucket and set `YOUTUBE_TOKEN_BUCKET_NAME` to its name. The existing R2 credentials must be allowed to read and write it.
5. Add these environment variables to Vercel (and `.env.local` for local work):
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` from the OAuth client.
   - `YOUTUBE_OWNER_CHANNEL_ID`, the exact YouTube channel ID allowed to sign in and receive uploads. This also supports Brand Accounts; find it in YouTube Studio → Settings → Channel → Advanced settings.
   - `APP_ORIGIN`, the exact app origin without a trailing slash.
   - `YOUTUBE_TOKEN_BUCKET_NAME` only if you chose a separate private bucket; otherwise leave it blank.
   - `APP_SESSION_SECRET`, a random secret of at least 32 characters.
   - `YOUTUBE_TOKEN_ENCRYPTION_KEY`, a base64-encoded random 32-byte key.

   Generate the two secrets in PowerShell:

   ```powershell
   $session = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(48))
   $youtubeKey = [Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
   $session
   $youtubeKey
   ```

6. Deploy, confirm the privacy policy URL is publicly accessible, then open the app and choose **Continue with Google**. The app verifies the selected YouTube channel against `YOUTUBE_OWNER_CHANNEL_ID` before allowing sign-in, so select the intended Brand Account when Google offers one. Anyone who can authorize that channel may sign in; while OAuth is in Testing, keep the Google test-user list limited to people you trust. The YouTube refresh token is encrypted with AES-256-GCM before being stored in the configured R2 bucket; browser sessions use a signed, HttpOnly cookie. A short-lived access token is sent to the browser only to complete the selected video upload; the refresh token never leaves the server.

If the OAuth consent screen remains in Testing, Google may expire refresh tokens after seven days; reconnect YouTube if uploads stop authorizing. Google/YouTube can still enforce channel upload limits independently of Buffer.

## Cloud projects and clip archives

Projects, generated clips, captions, clip boundaries, and Facebook/YouTube delivery status are saved to the configured R2 bucket. The original source video stays on the user's device and is not archived; reopening a project restores its generated clips and history, and the original source can be selected again to create or re-cut clips.

The existing bucket selected for media must allow the app's R2 credentials to list, read, write, and delete objects. Its CORS policy must allow `GET` and `PUT` from the app's origin so the browser can restore archived clips and upload new ones. Clip uploads use short-lived presigned PUT URLs to avoid serverless request-size limits. Project IDs use random UUIDs rather than video fingerprints.

The selected bucket is public: saved clip URLs and project manifests may be accessible to anyone who obtains their URLs. Random project IDs make URLs harder to guess, but do not make public objects private. Deleting a project removes its manifest and archived clips; separate temporary Buffer media remains until removed from the bucket or expired by its lifecycle rules.

Projects saved before cloud archiving only existed in the browser's project list. Their names/statuses can be migrated, but clips and delivery history that were never persisted cannot be recovered.
