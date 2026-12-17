# Paper Snap

A web app for iPhone that finds a sheet of paper in the camera view and takes the photo by itself once the page is held still and the picture is sharp. It straightens and crops the page, and keeps photos on the phone only.

Open the site in Safari, tap Share → Add to Home Screen, then open it from the Home Screen icon.

Files: `index.html`, `style.css`, `app.js` (detection, sharpness check, capture, gallery), `sw.js` (offline cache), `manifest.webmanifest`.

Zoom buttons (0.5 / 1 / 2, plus pinch) appear above the shutter. 0.5 and 0.6 use the ultra-wide camera when Safari lists it. When part of the page is covered or outside the picture, the outline turns orange and dashed, and after a slightly longer hold it saves what is visible. "Save to Photos" opens the share sheet, because iPhone web apps cannot write to Photos on their own.

Page detection lives in `detect.js`: it tries several brightness cut-offs (so uneven light doesn't split the page), keeps the most sheet-like bright area, fits four straight sides, then snaps each side onto the strongest nearby page border. Corners hidden under objects are rebuilt where the sides meet. Pinch with two fingers to zoom; below 1× it switches to the ultra-wide camera when you let go.

Two modes under the zoom buttons: **Page** finds the sheet, straightens and crops it. **Letters** looks for sharp text anywhere in the picture and then saves the whole picture, uncropped. Big letters (phone held close to the page) are judged by how readable they are, so close-ups are taken right away.

After each photo the app waits a moment (3 s by default, Settings → Pause between photos) so it never takes a burst of pictures.

The lock at the top right keeps the zoom and the mode (Page or Letters) as they are until you tap it again; it stays locked when you reopen the app.
