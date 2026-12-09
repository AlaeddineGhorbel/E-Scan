# E-Scan — Technical Architecture

## 1. Architecture principles

- Local-first: core scanning works without an account or network connection.
- Deterministic local processing: no generative AI model and no cloud AI API; use OpenCV image-processing algorithms, optionally assisted by lightweight on-device ML segmentation (e.g. ONNX / ML Kit Document Scanner) strictly for boundary detection under shadows and complex backgrounds.
- Original preservation: never overwrite the source capture.
- Modular design: keep capture, processing, OCR, PDF, storage and monetization separate.
- Platform-aware UX: Web and Android are developed as separated applications tailored to each platform's capabilities.

## 2. Proposed application structure

### Web (Phase 1 priority)
- React and TypeScript with Vite for a responsive browser application.
- OpenCV.js/WebAssembly for deterministic perspective warp and image-processing operations (moving heavy work into a Web Worker).
- Optional lightweight local ONNX Runtime Web segmentation model for shadow-robust document corner detection.
- Browser camera APIs where available, plus image/PDF import.
- IndexedDB and browser file APIs for local-first workflows, subject to browser storage limits.
- A PDF generation and rendering layer selected after a technical proof of concept.

### Android (Phase 2 — native Android only)
- Kotlin and Jetpack Compose for the application UI and workflow.
- CameraX integration for live preview, focus, flash and exposure controls.
- Google ML Kit Document Scanner and/or native OpenCV (C++ via JNI) for real-time boundary detection, geometric correction and image enhancement.
- Room / SQLite and app-private file storage for document metadata and files.
- PDF generation and conventional OCR (Tesseract) through separately replaceable modules.

### Shared logic
The product should share processing specifications, test images, filter definitions and quality tests across platforms. Do not assume that one compiled binary or one camera implementation will provide identical capabilities on Android and Web.

## 3. Image-processing pipeline

1. Import or capture the source image.
2. Preserve the original bytes and metadata where practical.
3. Assess image dimensions, blur, exposure and clipping.
4. Detect candidate document boundaries.
5. Rank candidate quadrilaterals using geometry, edge continuity and image evidence.
6. Let the user confirm or adjust the four corners.
7. Apply perspective transformation.
8. Apply the selected enhancement profile.
9. Preview the result beside the original.
10. Save a new processed page without replacing the original.
11. Assemble selected pages into a PDF or export images.

Every stage should be testable independently. Processing parameters must be conservative and adjustable.

## 4. OpenCV responsibilities

Candidate operations include:
- Color-space conversion
- Denoising and illumination estimation
- Edge detection
- Contour extraction
- Polygon approximation
- Quadrilateral validation
- Perspective transformation
- Morphological operations
- CLAHE and histogram-based contrast adjustment
- Adaptive thresholding
- Sharpening with safeguards against halos and noise

No single filter is suitable for every document. Preserve a color mode and original mode as safe alternatives to aggressive black-and-white conversion.

## 5. OCR

Initial candidate: Tesseract, evaluated separately for Android and Web deployment.

OCR is an optional text-extraction layer. It must not alter the scanned image. Benchmark English, French and Arabic independently, including Arabic right-to-left text and mixed-language pages. Select language packs and packaging strategy after measuring application size, speed and recognition quality.

## 6. Backend and synchronization

A backend is not required for local scanning. If accounts, subscriptions or synchronization are introduced, Supabase is a candidate for:
- Authentication
- PostgreSQL metadata
- Private object storage
- Row-level security
- Account and document lifecycle operations

Cloud synchronization must be opt-in. Use private buckets, strict authorization and secure transport. Do not store document files in public buckets.

## 7. Monetization boundaries

- Keep ad SDKs outside the capture and image-processing modules.
- Advertising modules must never receive document images, OCR text, file names or page contents.
- Premium entitlement checks must not block core free scanning.
- Validate purchases securely and follow each platform's current billing policies.
- Web advertising provider must explicitly support the deployed product format.

## 8. Suggested repository layout

```text
E-Scan/
├── apps/
│   ├── web/              # React + TypeScript application (Phase 1 priority)
│   └── android/          # Native Kotlin + Jetpack Compose application (Phase 2)
├── packages/
│   ├── scan-core-spec/   # Shared processing contracts and fixtures
│   └── quality-tests/    # Cross-platform benchmark definitions
├── docs/
│   ├── PRODUCT_SPEC.md
│   ├── ARCHITECTURE.md
│   └── ROADMAP.md
├── test-assets/
│   └── README.md         # Dataset guidance; do not commit private documents
├── .gitignore
└── README.md
```

Currently, the Web prototype lives at the repository root while Phase 1 is iterated on; moving to `apps/web/` and `apps/android/` is planned once the Web core stabilizes.

## 9. Technical spikes before committing to full implementation

1. Evaluate lightweight local ONNX document-segmentation models (WebAssembly/WebGPU) against cast shadows and full-frame pages.
2. Measure OpenCV.js/WebAssembly Worker performance in mobile and desktop browsers.
3. Evaluate PDF libraries (`pdf-lib` / `jspdf`) for image resolution, multipage support and file size on Web.
4. Test Tesseract packaging, language data size and Arabic/French/English OCR quality.
5. Verify Kotlin + CameraX + ML Kit Document Scanner / OpenCV C++ (JNI) on target Android devices.
6. Define a benchmark and baseline before optimizing filters.