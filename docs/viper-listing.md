# Viper listing: runbook

The page is `edzanelli.com/viper` (`src/pages/viper.html`). It is not in the menu; only the URL reaches it.
Photos, videos and the Carfax are served from S3, not from the site. The page reads their list from
`src/data/viper-media.json`, which `tools\viper-media.mjs` writes.

Every command below is for a Windows console (cmd or PowerShell), run from `c:\work\edzanelli`.

## 1. Make the web copies

```
cd c:\work\edzanelli
node tools\viper-media.mjs
```

It reads `C:\personal\Ed\Viper\images`, `C:\personal\Ed\Viper\videos\raw` and `C:\personal\Ed\Viper\carfax`
(never changing them) and writes to `C:\personal\Ed\Viper\web`:

```
web\photos\   <id>.jpg (2000 px), <id>-thumb.jpg (480 px)          all metadata removed, GPS included
web\videos\   <id>.mp4 (1080p H.264), <id>-poster.jpg, <id>-thumb.jpg   location and phone tags removed
web\carfax\   carfax-1B3BR65E7RV101768.pdf
```

It prints the counts and an estimated time first, then one line per file. For the current folders, about
6 minutes. Run it again whenever you add or remove a photo or video: files already done are skipped.
Other folders: `--images`, `--videos`, `--carfax`, `--out`. Without ffmpeg it stops and prints
`winget install --id Gyan.FFmpeg -e`.

Registration.jpg and SmogCertification.jpg are never processed: the first shows your name and home address, the
second the plate and the smog station's details. Both are listed under `"exclude"` in the manifest; add any other
file name there and run the tool again to keep it off the page. A run deletes from `web\` every file the manifest no
longer uses (an excluded or removed source), so it cannot be uploaded.

## 2. Optional: order and captions

Open `c:\work\edzanelli\src\data\viper-media.json` in Sublime. The first item is the hero photo at the top of the
page (and the picture a shared link shows). Move whole `{ ... }` blocks to reorder (mind the commas), and type
captions between the quotes. Leave the other fields alone. An entry:

```json
{
  "id": "pxl-20260718-200245429",
  "source": "PXL_20260718_200245429.jpg",
  "type": "photo",
  "caption": "Driver's side, top down",
  "full": "photos/pxl-20260718-200245429.jpg",
  "thumb": "photos/pxl-20260718-200245429-thumb.jpg",
  "poster": null,
  "width": 2000,
  "height": 1500,
  "duration": null
}
```

Running the tool again keeps your order and captions; it only appends new files at the end and drops files you
deleted from the source folders. Then rebuild and look:

```
npm run build:site
npm run serve
```

and open http://localhost:8080/viper (thumbnails appear once step 4 is done).

## 3. Create the bucket (once)

In the AWS console, S3, **Create bucket**:

1. Bucket name `edzanelli-media`, region **US West (N. California) us-west-1**.
2. Object Ownership: leave **ACLs disabled**.
3. Block Public Access settings for this bucket: uncheck **Block all public access**, and tick the warning
   acknowledgement. This changes this bucket only.
4. Leave everything else as it is. **Create bucket**.
5. Open the bucket, **Permissions** tab, **Bucket policy**, **Edit**, paste this, **Save changes**:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "PublicReadViperListing",
      "Effect": "Allow",
      "Principal": "*",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::edzanelli-media/viper/*"
    }
  ]
}
```

Only objects under `viper/` are readable by anyone; nothing can be listed or written. If Save fails with
"Access denied" mentioning Block Public Access, the account-wide setting is on: S3, **Block Public Access settings
for this account**, shows it.

## 4. Upload

1. In the bucket, **Create folder**, name `viper`, **Create folder**. Open `viper/`.
2. **Upload**, then drag the three folders `photos`, `videos` and `carfax` from `C:\personal\Ed\Viper\web` onto
   the page (the folders, so the paths stay `viper/photos/...`). **Upload**. About 330 MB.
3. Check two in a browser. This should show the hero photo:
   https://edzanelli-media.s3.us-west-1.amazonaws.com/viper/photos/pxl-20250830-001605203.jpg
   and this should open the Carfax report:
   https://edzanelli-media.s3.us-west-1.amazonaws.com/viper/carfax/carfax-1B3BR65E7RV101768.pdf
   "AccessDenied" means the bucket policy (step 3) is missing or the path is not under `viper/`.

After a later run of the tool, upload the same way; the console replaces files with the same name.

## 5. Push

Only after step 4's two URLs open: Amplify builds main on every push, so the page goes live with the push.
The listing is already committed on main. If you changed the manifest in step 2, commit that first:

```
cd c:\work\edzanelli
git status
git add src/data/viper-media.json
git commit -m "Viper listing: gallery order and captions"
```

Then push:

```
cd c:\work\edzanelli
git log --oneline origin/main..main
git push origin main
```

Amplify builds and deploys in a few minutes.

## 6. Verify

1. https://edzanelli.com/viper opens the listing: the hero photo, title, price, both cards, the gallery.
2. Click a photo and a video: the viewer opens; arrow keys and Esc work; the video plays.
3. **Carfax report (PDF)** opens the report; **Email me** opens a mail to ed@edzanelli.com with the subject
   "1994 Viper RT/10".
4. The menu does not show it.
5. Paste the link into a message to yourself: the preview shows the hero photo, the title and the price.

## Takedown

1. Remove the page and its manifest, then push:

```
cd c:\work\edzanelli
git rm src/pages/viper.html src/data/viper-media.json
git commit -m "Viper listing taken down"
git push origin main
```

   After Amplify deploys, edzanelli.com/viper no longer exists.

2. AWS console, S3, `edzanelli-media`: tick the `viper/` folder, **Delete**, type `permanently delete`,
   **Delete objects**.
3. Optional, to remove the bucket too: select `edzanelli-media`, **Empty** (type `permanently delete`), then
   **Delete** (type the bucket name).
