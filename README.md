# Paper Snap

A web app for iPhone that finds a sheet of paper in the camera view and takes the photo by itself once the page is held still and the picture is sharp. It straightens and crops the page, and keeps photos on the phone only.

Open the site in Safari, tap Share → Add to Home Screen, then open it from the Home Screen icon.

Files: `index.html`, `style.css`, `app.js` (detection, sharpness check, capture, gallery), `sw.js` (offline cache), `manifest.webmanifest`.

Zoom buttons (0.5 / 0.6 / 1× / 2) appear above the shutter. 0.5 and 0.6 use the ultra-wide camera when Safari lists it. When part of the page is covered or outside the picture, the outline turns orange and dashed, and after a slightly longer hold it saves what is visible. "Save to Photos" opens the share sheet, because iPhone web apps cannot write to Photos on their own.
