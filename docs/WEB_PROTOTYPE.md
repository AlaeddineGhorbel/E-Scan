# E-Scan Web Prototype

## Implemented

- React + TypeScript + Vite application shell.
- Local image import from device storage/gallery and live browser camera capture (`getUserMedia`, with native `capture="environment"` fallback on mobile). The original file is not overwritten.
- OpenCV.js runtime loading.
- Local browser corner detection using **DocAligner (`lcnet100`)** via self-hosted **ONNX Runtime Web** (`public/models/` and `public/ort/`), with automatic fallback to deterministic OpenCV heuristics (`detectByEdges`, `detectByBackground`, and shadow-polarity filtering).
- Candidate geometry checks and perspective correction.
- Manual adjustment of the four detected corners.
- Morphological paper-background estimation and luminance normalization with ink-preservation safeguards, plus mild sharpening.
- Original/result preview and PNG export.

## Run locally

Requires Node.js 20+ and npm:

```bash
npm install
npm run dev
```

The OpenCV.js runtime currently loads from the official OpenCV documentation CDN. An internet connection is required for image processing. Before release, pin and host a tested OpenCV.js build locally.

## Detection strategy and limitations

E-Scan analyzes a reduced copy of the image. It searches for quadrilaterals using edge contours (including a morphological close pass to suppress interior text lines) and a background-color segmentation strategy (skipped when the photo border already appears to be light full-frame paper).

Candidates are filtered using area, side lengths, convexity, corner angles, opposite-side balance, and an inside/outside Lab luminance polarity check (`isShadowCandidate`) that rejects cast shadows surrounded by brighter paper. These remain deterministic computer-vision heuristics, not a learned segmentation model. A table with a color close to the paper, cluttered surroundings, curled pages, or heavily cropped edges can still require manual handle adjustment. Evaluating a lightweight local ONNX segmentation model is the planned next step in [ROADMAP.md](ROADMAP.md).

## Image enhancement

After perspective correction, E-Scan estimates local paper illumination on a downscaled copy of the Lab `L` channel using morphological closing followed by Gaussian smoothing, then normalizes toward the 85th percentile paper target while damping gain on dark ink strokes. A mild unsharp mask is then applied.

This lifts broad and cast shadows without turning clean white areas gray, while preserving colored stamps and signatures. Strong or hard-edged shadows may still leave subtle artifacts; always keep the original capture intact.

## Manual validation checklist

Real-photo validation is still required. Test at least:
1. Flat A4 page on a contrasting background.
2. Page photographed at a strong angle.
3. Low-contrast page on a light table.
4. A cast shadow touching one or more page edges.
5. Uneven lighting across the page.
6. Curled page or book page.
7. Multiple sheets visible in one photo.
8. Document touching or cropped by the image edge.
9. Text-heavy page with small print, stamps and signatures.

For each case, compare the result with the original: correct page boundary, all four edges preserved, no text/signature loss, no excessive color shift, and no sharpening halos. Record false detections as failures rather than silently accepting them.

## Not implemented yet

Enhancement profiles, multi-page documents, PDF export, OCR, persistence and the native Android application remain future milestones. No representative real-device quality benchmark has been completed yet.
