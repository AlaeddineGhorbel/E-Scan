# E-Scan — Development Roadmap

This roadmap is milestone-based. Dates and estimates will be set after the technical spikes.

## Milestone 0 — Repository and product foundation
- [x] Create public repository.
- [x] Record product decisions and initial architecture.
- [ ] Confirm license and contribution policy.
- [ ] Create issue labels and milestone plan.
- [ ] Add CI checks.

## Milestone 1 — Web Technical Proof of Concept (Phase 1 priority)
- [x] React Web image import and camera capture (`getUserMedia` + native mobile camera fallback).
- [x] OpenCV.js perspective-correction proof of concept on Web.
- [ ] Shadow-robust boundary detection (illumination normalization + local ONNX segmentation evaluation).
- [ ] Self-hosted OpenCV.js WASM build + Web Worker offloading.
- [ ] Confirm PDF generation options.

## Milestone 2 — First Web Scanning Workflow
- [x] Capture/import page (camera + local file/gallery).
- [x] Initial automatic boundary-detection heuristic on Web (shadow & full-frame hardening in progress).
- [x] Manual corner adjustment.
- [x] Initial Web perspective correction (quality validation pending).
- [x] Original and processed preview.
- [ ] Save page locally (IndexedDB).

## Milestone 3 — Document and PDF workflow
- [ ] Multi-page documents.
- [ ] Page reorder, rotate, replace and delete.
- [ ] PDF and image export.
- [ ] Merge and split PDF.
- [ ] Share and download.

## Milestone 4 — Quality and OCR
- [ ] Color, grayscale and adaptive black-and-white profiles.
- [ ] Shadow and illumination correction.
- [ ] Noise reduction and restrained sharpening.
- [ ] Blur and glare warnings.
- [ ] Tesseract proof of concept.
- [ ] English, French and Arabic benchmark.

## Milestone 5 — Native Android Application (Phase 2 — Kotlin + Jetpack Compose)
- [ ] CameraX capture with focus, flash and exposure controls.
- [ ] On-device boundary detection & shadow handling (ML Kit Document Scanner / OpenCV C++).
- [ ] Local document library (Room + app-private storage) and PDF/OCR parity.

## Milestone 6 — Accounts and optional cloud
- [ ] Decide whether cloud sync is needed for first release.
- [ ] Authentication, if enabled.
- [ ] Private storage and access policies.
- [ ] Explicit sync controls.
- [ ] Account/data deletion workflow.

## Milestone 7 — Commercial release
- [ ] Free/Premium feature matrix finalized.
- [ ] Android billing integration.
- [ ] Compatible Web advertising provider selected.
- [ ] Consent and privacy flows.
- [ ] Store listing, screenshots and support pages.
- [ ] Production testing and release.

## Release gates

A milestone is complete only when:
- Acceptance criteria are documented.
- Automated tests pass where applicable.
- Manual tests cover supported devices/browsers.
- No known data-loss issue remains.
- User-facing limitations are documented.