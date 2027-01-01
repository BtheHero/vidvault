# VidVault

A private gallery for videos and images that runs on GitHub Pages, and a Firefox extension that saves them to it from the sites you visit.
There is no server. Everything is kept in your own Google Drive, Dropbox, MEGA or S3-compatible storage (Cloudflare R2, Backblaze B2, Wasabi, AWS), and your browser talks to them directly.

## Set up

### 1. Put the site online

In this repository on GitHub, open **Settings > Pages**. Under **Build and deployment** choose **Deploy from a branch**, then branch `main` and folder `/docs`, and press **Save**. After a minute the site is at `https://<your name>.github.io/<repository>/`.

On a free GitHub account, Pages needs the repository to be public. The code holds no passwords or keys. Anyone can open the site, but it shows them an empty gallery: your connections exist only in your own browser.

### 2. Connect storage

Open **Storage** on the site.

| Service | You need |
| --- | --- |
| MEGA | Email and password, plus a two-factor code if you use one. The password is not stored, only the session. The quickest to start with. |
| Google Drive | A free Google registration for your site. The dialog lists the steps. VidVault only sees files it created. |
| Dropbox | A free Dropbox app for your site. The steps are below and in the dialog. VidVault only sees a folder of its own, under `Apps`. |
| S3-compatible | A private bucket, a key limited to it, and a CORS rule that the dialog gives you to paste. |

To connect Dropbox:

1. Open https://www.dropbox.com/developers/apps/create and choose **Scoped access**, then **App folder**. Give the app any name that is still free.
2. On the **Permissions** tab, tick `account_info.read`, `files.metadata.read`, `files.content.read` and `files.content.write`, and press **Submit**. Do this before connecting: a sign-in only gets the permissions that were ticked at the time.
3. On the **Settings** tab, add the address of your site under **Redirect URIs**. The dialog shows it.
4. Copy the **App key** into the dialog. The secret is not needed.

### 3. Install the extension

Regular Firefox only keeps extensions signed by Mozilla. Signing is free and does not list the extension publicly.

1. Make a zip of the *contents* of the `extension` folder, or run `npm run ext:build`, which puts one in `dist/`.
2. Sign in at https://addons.mozilla.org/developers/, choose **Submit a New Add-on**, then **On your own**, and upload the zip.
3. Download the signed `.xpi` file and open it in Firefox.

To try it without signing, open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and pick `extension/manifest.json`. Firefox removes it when it closes.

If Mozilla says the add-on ID is taken, change `browser_specific_settings.gecko.id` in `extension/manifest.json`. Raise `version` each time you upload again.

### 4. Connect the extension

Open your VidVault site, press the extension's toolbar button and choose **Connect to this gallery**.

## Save videos

- Point at a player and press **Save to VidVault**.
- Or press the toolbar button. It lists the players and the video files the page loaded, and lets you choose the storage.
- Or right-click a video, a link or the page.
- Or press **Add** on the site to upload files, or to paste a link when the extension is connected.

Firefox downloads the video with your own connection and login, then uploads it. Keep Firefox open while it works.

### Save images

- Right-click an image and choose **Save this image to VidVault**. This also works on a link to an image.
- Right-click a video or live stream and choose **Save this frame as an image to VidVault**. It saves the picture that was showing when you right-clicked, in the video's full size. Copy-protected videos do not allow it.
- Or press **Add** on the site to upload image files.

The extension takes the largest version that the page mentions, which can be larger than what you see. JPEG, PNG, GIF, WebP, AVIF, HEIC, BMP and SVG are kept as they are. Firefox cannot show HEIC, so those have no thumbnail there, but they can be downloaded.

Some sites show a menu of their own on a right-click. Hold **Shift** while you right-click to get Firefox's menu. When several entries apply, Firefox puts them together under **Save to VidVault**.

A small window then asks for a name, with a suggestion filled in. Press **Enter** to save, or **Esc** to cancel.

On the site, click an image for full screen, and use the arrow keys to go to the next one.

### Save only a section

Tick **Save only a section** in the extension's window and give the times, for example from 5:54 to 23:11, then press **Save**. **Now** fills in the moment the player is at. An empty end means the end of the video. Only that part is downloaded, unless the site hands out whole files only. The section can begin a few seconds early, because a video can only start at a complete frame. The times are those of the video itself, so an advert that the site plays first does not count.

### Continue an unfinished save

The extension's window lists saves that stopped because you pressed **Pause**, the connection failed or Firefox was closed. Press **Resume** to go on with what was already downloaded. If the video's link has expired, reload the page, press play and save it again: that continues the same download.

- Before continuing, a little of what was kept is compared with what the site sends now. If they differ, the download starts over.
- If only the upload was missing, the upload starts again and nothing is downloaded twice.
- Some sites do not allow continuing a plain file. Those start over.
- What was downloaded takes up space on your computer until the video is saved or you press **Remove**, or for 30 days. A stream needs up to twice its size while it is being joined.
- Logins for the site are not written down, and saves from private windows are not remembered after a restart.

### What cannot be saved

- YouTube, and other sites that hand their player scrambled fragments instead of a file or a standard stream.
- Videos protected with DRM: Netflix, Disney+, Prime Video and similar. VidVault does not try to get around it.
- Live streams that have not ended.

Move along the player's progress bar to see frames from the video. Each video has a sheet of 100 small pictures next to it (`[id].frames.jpg`), made when it is saved, or the first time it plays if it has none. On longer videos, a closer picture is read from the video itself when the pointer rests. This needs a browser with WebCodecs and a format it can decode; without that you only see the time. Keys: space or K plays and pauses, the arrows skip 5 seconds, M mutes and F fills the screen.

To remove parts of a video, open it and press **Cut**. Mark one or more sections, play it to check, then save the result as a new video or in place of the original. To save only certain sections instead, choose **Save sections**: each becomes a video of its own, or all of them together become one. What stays is copied, not converted, so it keeps its quality. For that reason a removed section can only end, and a saved one only begin, where a complete frame is, usually every few seconds; the editor moves it there and shows it.

Videos are stored as they are, without conversion. A few unusual formats may not play in every browser, but can still be downloaded.

Save only what you have the right to keep. Many sites restrict downloading in their terms.

## Watch on your phone or another computer

On the site, open **Storage** and choose **Use on another device**. It makes a code locked with a passphrase. Open the site on the other device, choose **I have a transfer code**, and enter both.

## Good to know

- **Your keys** are kept in the browser's storage for the site, and in the extension. Anyone who can use your browser profile can open the gallery. All GitHub Pages sites under one account share that storage, so do not publish untrusted code in your other repositories.
- **To cut off a lost device**, change your MEGA password, remove the app at https://myaccount.google.com/connections or https://www.dropbox.com/account/connected_apps, or delete the bucket's key. Then reconnect.
- **In your cloud drive** there is a `VidVault` folder with the videos and images under readable names, thumbnails, and `vidvault-index.json`, which holds titles, tags and favourites. If the index is lost, the videos still appear, named after their files. Keep the code in square brackets if you rename a file. In MEGA you may move these files or rename their folder.
- **Files you put in that folder yourself** are shown as well. For MEGA, the gallery also tells you when there are videos and images elsewhere in the account, and can show those too. Deleting one of your own files in the gallery moves it to MEGA's rubbish bin. Google Drive only shows VidVault the files that VidVault made, and Dropbox only its own folder.
- **If Firefox clears the site's data**, for example because it is set to delete cookies and site data when it closes, the connections on the site go with it. Your files stay. With the extension connected, they come back when you open the site. Otherwise connect your storage again.
- **Editing on two devices in the same few seconds** can lose one of the edits. Videos are never lost this way.
- **MEGA limits** how much free accounts may download per day, and that includes watching.

## How it works

```
Firefox extension: download, join streams into one file ──► Drive, Dropbox, MEGA, S3
Site: list, details, thumbnails, images ◄──► Drive, Dropbox, MEGA, S3
Player ◄── service worker ◄── page: fetches and decrypts the part being watched ◄── Drive, Dropbox, MEGA
```

- `docs/` is the site. `docs/lib/storage/` has one file per service, and `index.js` there describes how to add one.
- `docs/lib/library.js` reads and writes the gallery. `docs/sw.js` and `docs/lib/player.js` make remote files playable. `docs/controls.js` is the player's controls and `docs/frames.js` finds the pictures for its progress bar, which `docs/lib/frames.js` makes. `docs/cutter.js` is the cutting editor and `docs/lib/cut.js` writes the shorter file, also when the extension saves only a section. `docs/viewer.js` shows images and `docs/lib/image.js` recognises them.
- `extension/detect.js` decides what counts as a video, `download.js` fetches it, `dash.js` handles DASH streams.
- `extension/shared/` is a copy of `docs/lib` and `docs/vendor`. Run `npm run sync` after changing those.
- `docs/vendor/` holds [megajs](https://github.com/qgustavor/mega) (MIT), [Mediabunny](https://github.com/Vanilagy/mediabunny) (MPL-2.0) and [aws4fetch](https://github.com/mhart/aws4fetch) (MIT), unmodified. `npm run vendor` refreshes them from `node_modules`.

## Tests

```bash
npm ci
```

```bash
npm test
```

```bash
npm run test:e2e
```

They need `ffmpeg` to make sample videos. The last one drives a real Firefox and needs `geckodriver`. Cloud services are replaced by local stand-ins.

The first version of VidVault, with its own server and yt-dlp, is in the history at commit `66a7842`.
