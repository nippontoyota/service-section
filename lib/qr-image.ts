import QRCode from "qrcode";
import { PNG } from "pngjs";

// Android's WebView dark-mode rendering (used by apps like WhatsApp's in-app
// browser) algorithmically darkens images it classifies as simple flat icons
// -- a plain two-tone QR code is a textbook match, so it gets inverted into
// an unreadable negative regardless of this page's own color-scheme. Render
// at a higher resolution and box-downsample it so module edges pick up a
// continuum of in-between shades: the QR still reads correctly (scanners
// threshold/binarize and tolerate far more blur than this), but it no longer
// looks like a flat two-color icon to that classifier.
const SUPERSAMPLE = 4;

export async function qrCodeDataUrl(text: string, targetWidth = 480) {
 const buf = await QRCode.toBuffer(text, { width: targetWidth * SUPERSAMPLE, margin: 4, errorCorrectionLevel: "Q" });
 const src = PNG.sync.read(buf);
 const outW = Math.floor(src.width / SUPERSAMPLE), outH = Math.floor(src.height / SUPERSAMPLE);
 const out = new PNG({ width: outW, height: outH });
 const n = SUPERSAMPLE * SUPERSAMPLE;
 for (let y = 0; y < outH; y++) {
  for (let x = 0; x < outW; x++) {
   let r = 0, g = 0, b = 0, a = 0;
   for (let dy = 0; dy < SUPERSAMPLE; dy++) {
    for (let dx = 0; dx < SUPERSAMPLE; dx++) {
     const si = (src.width * (y * SUPERSAMPLE + dy) + (x * SUPERSAMPLE + dx)) << 2;
     r += src.data[si]; g += src.data[si + 1]; b += src.data[si + 2]; a += src.data[si + 3];
    }
   }
   const di = (outW * y + x) << 2;
   out.data[di] = Math.round(r / n); out.data[di + 1] = Math.round(g / n); out.data[di + 2] = Math.round(b / n); out.data[di + 3] = Math.round(a / n);
  }
 }
 return `data:image/png;base64,${PNG.sync.write(out).toString("base64")}`;
}
