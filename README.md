# VidVault

A private video gallery you run yourself, with a Firefox extension that saves videos from the pages you visit.
The files are kept in your own cloud accounts: Google Drive, MEGA, any S3-compatible bucket (Cloudflare R2, Backblaze B2, Wasabi, AWS, MinIO) or the server's disk.

## Start the server

With Docker:

```bash
cp .env.example .env
```

Set `APP_PASSWORD` in `.env`, then:

```bash
docker compose up -d --build
```

Without Docker you need Node.js 22.13 or newer, `ffmpeg` and `yt-dlp` (`pip install "yt-dlp[default]"`):

```bash
npm ci --omit=dev
```

```bash
APP_PASSWORD=choose-one npm start
```

Open http://localhost:8080 and sign in.

Sites change often. If saving from a big site stops working, update yt-dlp first: `docker compose build --no-cache --pull`, or `pip install -U "yt-dlp[default]"`.

## Install the Firefox extension

**To try it:** open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and pick `extension/manifest.json`. Firefox removes it when it closes.

**To keep it:** regular Firefox only keeps extensions signed by Mozilla. Signing is free and does not list the extension publicly.

1. Create API credentials at https://addons.mozilla.org/developers/addon/api/key/
2. Run:

   ```bash
   WEB_EXT_API_KEY=user:… WEB_EXT_API_SECRET=… npm run ext:sign
   ```
3. Open the `.xpi` file from `dist/` in Firefox.

If Mozilla says the add-on ID is taken, change `browser_specific_settings.gecko.id` in `extension/manifest.json`. Raise `version` each time you sign again.

**Connect it:** in VidVault, open **Extension** and create a key. Paste the address and key into the extension's settings.

## Save videos

- Point at a player and press **Save to VidVault**.
- Or open the toolbar button. It lists the players and the video files the page loaded, and lets you choose the storage.
- Or right-click a video, a link or the page.
- Or paste a link or drop files into the gallery with **Add video**.

If a video needs an account, turn on **Use my login for this site**. The site's cookies go to your VidVault, are stored encrypted, and are erased when the download succeeds or you clear the entry under Activity.
If a site still refuses, press **Send**: Firefox downloads the file itself and passes it on.

### What cannot be saved

- Videos protected with DRM: Netflix, Disney+, Prime Video, Spotify and similar. VidVault does not try to get around it.
- Live streams are recorded only from when you press Save until they end.

Save only what you have the right to keep. Many sites restrict downloading in their terms.

## Connect storage

Open **Storage** in the gallery.

| Service | You need |
| --- | --- |
| Google Drive | A free Google Cloud OAuth client. The dialog has the steps and the redirect address. VidVault only sees files it created. |
| MEGA | Email and password, plus a two-factor code if you use one. The password is not stored, only the session. |
| S3-compatible | Endpoint, bucket and access keys. |

Google accepts `http://localhost` as the redirect address, but any other address must be `https` with a real domain.

New videos go to the cloud account with the most free space, and to the next one if an upload fails. A video can have copies in several accounts, and playback uses whichever answers.

## Reach it from other devices

Put an HTTPS reverse proxy such as Caddy in front, set `PUBLIC_URL=https://your.domain` and `TRUST_PROXY=1`. Do not expose the plain HTTP port to the internet.

## Back up

Everything except the videos is in the data folder (`./data`, or the `vidvault` Docker volume). `vidvault.db` is the catalogue and `secret.key` decrypts the storage credentials, so keep both, and keep them private.

## How it works

```
Firefox extension ──► server ──► yt-dlp / direct download ──► ffmpeg ──► storage driver ──► Drive, MEGA, S3, disk
Browser ◄── gallery ◄── server ◄── byte ranges ◄───────────────────────── storage driver
```

- `server/downloader.js` tries each way of getting a video, best first.
- `server/media.js` repackages files so browsers can play and seek in them. It converts only when it must.
- `server/storage/` has one file per service. To add one, write the five functions described in `index.js`.
- `extension/detect.js` decides what counts as a video. `background.js` watches requests, `content.js` adds the button.

## Tests

```bash
npm test
```

```bash
npm run test:e2e
```

The second drives a real Firefox and needs `geckodriver`. Cloud services are replaced by local stand-ins in both.
