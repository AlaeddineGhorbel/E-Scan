import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { findCorners } from "./detect";
import type { Point } from "./detect";
import { detectCornersWithModel, warmupCornerModel } from "./modelDetect";

type OpenCV = any;

const MAX_SIDE = 4096;

/** Lit l’image à sa résolution réelle (cv.imread(img) utiliserait la taille affichée à l’écran). */
function readFullResolution(cv: OpenCV, image: HTMLImageElement): OpenCV {
  const ratio = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * ratio));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * ratio));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas 2D indisponible");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return cv.imread(canvas);
}

/** Atténue les ombres et l'éclairage irrégulier sans modifier les teintes du document.
 * Estime le fond papier local par fermeture morphologique (ignore le texte fin)
 * sur une copie réduite, puis normalise uniquement la luminance Lab.
 */
function correctUnevenLighting(cv: OpenCV, input: OpenCV): OpenCV {
  const lab = new cv.Mat();
  const channels = new cv.MatVector();
  const illumination = new cv.Mat();
  const normalized = new cv.Mat();
  const merged = new cv.Mat();
  const correctedChannels = new cv.MatVector();
  let l: OpenCV | undefined;
  let a: OpenCV | undefined;
  let b: OpenCV | undefined;
  let smallL: OpenCV | undefined;
  let closedL: OpenCV | undefined;
  let blurredBg: OpenCV | undefined;
  let kernel: OpenCV | undefined;
  try {
    // OpenCV.js expose RGB2Lab / Lab2RGB (pas RGBA2Lab / Lab2RGBA).
    // On retire puis rétablit explicitement le canal alpha.
    const rgb = new cv.Mat();
    try {
      cv.cvtColor(input, rgb, cv.COLOR_RGBA2RGB);
      cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);
    } finally {
      rgb.delete();
    }
    cv.split(lab, channels);
    l = channels.get(0);
    a = channels.get(1);
    b = channels.get(2);

    // Estime le fond papier à résolution réduite pour rester rapide sur mobile.
    const bgScale = Math.min(1, 420 / Math.max(l.cols, l.rows));
    const sw = Math.max(16, Math.round(l.cols * bgScale));
    const sh = Math.max(16, Math.round(l.rows * bgScale));
    smallL = new cv.Mat();
    cv.resize(l, smallL, new cv.Size(sw, sh), 0, 0, cv.INTER_AREA);

    const rawK = Math.max(15, Math.min(45, Math.round(Math.min(sw, sh) * 0.065)));
    const kSize = rawK % 2 === 0 ? rawK + 1 : rawK;
    kernel = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(kSize, kSize));
    closedL = new cv.Mat();
    blurredBg = new cv.Mat();
    cv.morphologyEx(smallL, closedL, cv.MORPH_CLOSE, kernel);
    cv.GaussianBlur(closedL, blurredBg, new cv.Size(0, 0), Math.max(4, kSize * 0.35));

    // Cible de blanc papier basée sur le 85e percentile du fond estimé (sans trier).
    const hist = new Uint32Array(256);
    const bgSmallData = blurredBg.data as Uint8Array;
    for (let i = 0; i < bgSmallData.length; i += 1) {
      hist[bgSmallData[i]] += 1;
    }
    const targetRank = Math.floor(bgSmallData.length * 0.85);
    let acc = 0;
    let p85 = 215;
    for (let v = 0; v < 256; v += 1) {
      acc += hist[v];
      if (acc >= targetRank) {
        p85 = v;
        break;
      }
    }
    const targetPaper = Math.min(242, Math.max(212, p85 + 12));

    cv.resize(blurredBg, illumination, new cv.Size(l.cols, l.rows), 0, 0, cv.INTER_LINEAR);

    const sourcePixels = l.data as Uint8Array;
    const lightPixels = illumination.data as Uint8Array;
    normalized.create(l.rows, l.cols, cv.CV_8UC1);
    const outputPixels = normalized.data as Uint8Array;
    for (let i = 0; i < sourcePixels.length; i += 1) {
      const srcL = sourcePixels[i];
      const bg = Math.max(28, lightPixels[i]);
      // Limiter le gain évite d'amplifier le bruit dans les zones très sombres.
      const rawGain = Math.min(2.15, Math.max(0.92, targetPaper / bg));
      // Protège les traits d'encre sombres pour éviter de les délaver dans l'ombre.
      const inkThreshold = bg * 0.72;
      const gain = srcL < inkThreshold && rawGain > 1
        ? 1 + (rawGain - 1) * Math.max(0.35, srcL / Math.max(1, inkThreshold))
        : rawGain;
      outputPixels[i] = Math.max(0, Math.min(255, Math.round(srcL * gain)));
    }

    correctedChannels.push_back(normalized);
    correctedChannels.push_back(a);
    correctedChannels.push_back(b);
    cv.merge(correctedChannels, merged);
    const resultRgb = new cv.Mat();
    const result = new cv.Mat();
    try {
      cv.cvtColor(merged, resultRgb, cv.COLOR_Lab2RGB);
      cv.cvtColor(resultRgb, result, cv.COLOR_RGB2RGBA);
      return result;
    } catch (error) {
      result.delete();
      throw error;
    } finally {
      resultRgb.delete();
    }
  } finally {
    correctedChannels.delete();
    channels.delete();
    lab.delete();
    illumination.delete();
    normalized.delete();
    merged.delete();
    [l, a, b, smallL, closedL, blurredBg, kernel].forEach((mat) => {
      if (mat) { try { mat.delete(); } catch { /* déjà libéré */ } }
    });
  }
}

/** Redresse le quadrilatère `corners` (coordonnées en pixels de `source`) vers `canvas`. */
function warpToCanvas(cv: OpenCV, source: OpenCV, corners: Point[], canvas: HTMLCanvasElement): boolean {
  const [topLeft, topRight, bottomRight, bottomLeft] = corners;
  const width = Math.max(
    Math.hypot(bottomRight.x - bottomLeft.x, bottomRight.y - bottomLeft.y),
    Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y)
  );
  const height = Math.max(
    Math.hypot(topRight.x - bottomRight.x, topRight.y - bottomRight.y),
    Math.hypot(topLeft.x - bottomLeft.x, topLeft.y - bottomLeft.y)
  );
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 8 || height < 8) return false;

  let sourcePoints: OpenCV | undefined;
  let destinationPoints: OpenCV | undefined;
  let transform: OpenCV | undefined;
  let warped: OpenCV | undefined;
  let litCorrected: OpenCV | undefined;
  let softened: OpenCV | undefined;
  let sharpened: OpenCV | undefined;
  try {
    sourcePoints = cv.matFromArray(4, 1, cv.CV_32FC2, [
      topLeft.x, topLeft.y, topRight.x, topRight.y,
      bottomRight.x, bottomRight.y, bottomLeft.x, bottomLeft.y
    ]);
    destinationPoints = cv.matFromArray(4, 1, cv.CV_32FC2, [
      0, 0, width - 1, 0, width - 1, height - 1, 0, height - 1
    ]);
    transform = cv.getPerspectiveTransform(sourcePoints, destinationPoints);
    warped = new cv.Mat();
    cv.warpPerspective(
      source, warped, transform,
      new cv.Size(Math.round(width), Math.round(height)),
      cv.INTER_CUBIC, cv.BORDER_REPLICATE
    );

    // Corrige d'abord les variations d'éclairage et les ombres portées.
    litCorrected = correctUnevenLighting(cv, warped);
    // Netteté modérée après correction : évite les halos et la suraccentuation.
    softened = new cv.Mat();
    sharpened = new cv.Mat();
    cv.GaussianBlur(litCorrected, softened, new cv.Size(0, 0), 0.9);
    cv.addWeighted(litCorrected, 1.22, softened, -0.22, 0, sharpened);
    cv.imshow(canvas, sharpened);
    return true;
  } finally {
    [sourcePoints, destinationPoints, transform, warped, litCorrected, softened, sharpened].forEach((mat) => {
      if (mat) { try { mat.delete(); } catch { /* déjà libéré */ } }
    });
  }
}

export default function App() {
  const imageRef = useRef<HTMLImageElement>(null);
  const outputRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const cameraWantedRef = useRef(false);
  const nativeCameraInputRef = useRef<HTMLInputElement>(null);
  const feedbackRef = useRef<HTMLParagraphElement>(null);
  const overlayRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<number | null>(null);
  const [sourceUrl, setSourceUrl] = useState("");
  const [fileName, setFileName] = useState("");
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  // Coins du document, en fractions (0 à 1) de la largeur et de la hauteur de l’image.
  const [corners, setCorners] = useState<Point[] | null>(null);
  const [opencvReady, setOpencvReady] = useState(false);
  const [opencvError, setOpencvError] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [facingMode, setFacingMode] = useState<"environment" | "user">("environment");
  const [cameraError, setCameraError] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("Importez une photo ou utilisez la caméra pour commencer.");
  const [hasResult, setHasResult] = useState(false);

  useEffect(() => {
    let attempts = 0;
    const check = () => {
      // OpenCV.js peut terminer son initialisation après le chargement du
      // script : on vérifie le vrai moteur, pas seulement l'événement réseau.
      if (window.cv?.Mat) {
        setOpencvReady(true);
        setOpencvError(false);
        window.clearInterval(timer);
        return;
      }
      attempts += 1;
      if (attempts >= 200) {
        window.clearInterval(timer);
        setOpencvError(true);
      }
    };
    const onLoadError = () => {
      setOpencvError(true);
      window.clearInterval(timer);
    };
    window.addEventListener("opencv-load-error", onLoadError);
    window.addEventListener("opencv-ready", check);
    const timer = window.setInterval(check, 150);
    check();
    warmupCornerModel();
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("opencv-ready", check);
      window.removeEventListener("opencv-load-error", onLoadError);
    };
  }, []);

  useEffect(() => {
    return () => { if (sourceUrl) URL.revokeObjectURL(sourceUrl); };
  }, [sourceUrl]);

  useEffect(() => {
    if (cameraOpen && streamRef.current && videoRef.current) {
      videoRef.current.srcObject = streamRef.current;
      void videoRef.current.play().catch(() => {});
    }
  }, [cameraOpen]);

  useEffect(() => {
    return () => {
      cameraWantedRef.current = false;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    };
  }, []);

  function stopCameraStream() {
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }

  function closeCamera() {
    cameraWantedRef.current = false;
    stopCameraStream();
    setCameraOpen(false);
    setCameraError("");
  }

  async function startCamera(mode: "environment" | "user" = facingMode) {
    if (!navigator.mediaDevices?.getUserMedia) {
      nativeCameraInputRef.current?.click();
      return;
    }
    cameraWantedRef.current = true;
    stopCameraStream();
    setCameraError("");
    setCameraOpen(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: mode },
          width: { ideal: 2560 },
          height: { ideal: 1920 }
        },
        audio: false
      });
      if (!cameraWantedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }
    } catch (error) {
      if (!cameraWantedRef.current) return;
      stopCameraStream();
      const detail = error instanceof Error ? error.name : "";
      if (detail === "NotAllowedError" || detail === "PermissionDeniedError") {
        setCameraError("Accès caméra refusé par le navigateur. Autorisez la caméra ou utilisez « Appareil photo natif ».");
      } else {
        setCameraError("Caméra navigateur indisponible sur cet appareil. Utilisez « Appareil photo natif » ou importez une image.");
      }
    }
  }

  function switchCamera() {
    const nextMode = facingMode === "environment" ? "user" : "environment";
    setFacingMode(nextMode);
    void startCamera(nextMode);
  }

  function captureCameraPhoto() {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) {
      setCameraError("Le flux vidéo n’est pas encore prêt.");
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((blob) => {
      if (!blob) {
        setCameraError("Impossible de capturer la photo.");
        return;
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const file = new File([blob], `camera-${stamp}.jpg`, { type: "image/jpeg" });
      closeCamera();
      importImage(file);
    }, "image/jpeg", 0.95);
  }

  function resetImage() {
    closeCamera();
    setSourceUrl("");
    setFileName("");
    setCorners(null);
    setHasResult(false);
    setMessage("Importez une photo ou utilisez la caméra pour commencer.");
  }

  function importImage(file?: File) {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setMessage("Choisissez un fichier image pris en charge par le navigateur.");
      return;
    }
    closeCamera();
    setSourceUrl(URL.createObjectURL(file));
    setFileName(file.name);
    setCorners(null);
    setHasResult(false);
    setMessage("Image importée. Lancez la détection du document.");
  }

  function announce(text: string) {
    setMessage(text);
    window.setTimeout(() => feedbackRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 60);
  }

  function processDocument() {
    const cv = window.cv;
    const image = imageRef.current;
    const canvas = outputRef.current;
    if (!cv?.Mat || !image || !canvas || !image.complete || !image.naturalWidth) {
      setMessage("Le moteur de traitement ou l’image n’est pas encore prêt.");
      return;
    }

    setBusy(true);
    setMessage(corners ? "Redressement avec vos coins…" : "Recherche des bords du document…");

    window.setTimeout(async () => {
      let source: OpenCV | undefined;
      let stage = "Lecture de la photo";
      try {
        source = readFullResolution(cv, image);
        let fractions = corners;
        let notice = "";
        let autoWarp = true;

        if (!fractions) {
          stage = "Détection des coins";
          const modelCorners = await detectCornersWithModel(image);
          if (modelCorners) {
            fractions = modelCorners;
            setCorners(fractions);
            notice = "Bords détectés. Vérifiez les 4 points verts sur l’image Original ; déplacez-les si besoin puis appuyez sur « Appliquer les coins ».";
          } else {
            const found = findCorners(cv, source);
            fractions = found.corners.map((point) => ({ x: point.x / source.cols, y: point.y / source.rows }));
            setCorners(fractions);
            if (found.method === "default") {
              autoWarp = false;
              notice = "Les bords n’ont pas pu être détectés automatiquement. Placez les 4 points verts sur les coins du document (sur l’image Original), puis appuyez sur « Appliquer les coins ».";
            } else {
              notice = "Bords détectés. Vérifiez les 4 points verts sur l’image Original ; déplacez-les si besoin puis appuyez sur « Appliquer les coins ».";
            }
          }
        } else {
          notice = "Perspective corrigée avec vos coins. Téléchargez le résultat ou ajustez encore les points.";
        }

        if (!autoWarp) {
          setHasResult(false);
          announce(notice);
          return;
        }

        stage = "Redressement et correction de l’éclairage";
        const pixels = fractions.map((fraction) => ({ x: fraction.x * source.cols, y: fraction.y * source.rows }));
        if (!warpToCanvas(cv, source, pixels, canvas)) {
          setHasResult(false);
          announce("Les coins sont trop rapprochés ou trop déformés. Écartez-les autour du document puis réessayez.");
          return;
        }
        setHasResult(true);
        announce(notice);
      } catch (error) {
        console.error("E-Scan processing error:", stage, error);
        const detail = error instanceof Error ? error.message : String(error);
        announce(`Échec pendant « ${stage} » : ${detail.slice(0, 220)}`);
      } finally {
        if (source) { try { source.delete(); } catch { /* déjà libéré */ } }
        setBusy(false);
      }
    }, 30);
  }

  function downloadResult() {
    const canvas = outputRef.current;
    if (!canvas || !hasResult) return;
    canvas.toBlob((blob) => {
      if (!blob) { setMessage("Impossible de générer le fichier. Essayez une image plus petite."); return; }
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.download = `e-scan-${fileName.replace(/\.[^.]+$/, "") || "document"}.png`;
      link.href = url;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 4000);
    }, "image/png");
  }

  function startDrag(index: number, event: ReactPointerEvent<SVGCircleElement>) {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = index;
  }

  function moveDrag(event: ReactPointerEvent<SVGSVGElement>) {
    const index = dragRef.current;
    const svg = overlayRef.current;
    if (index === null || !svg || !natural.width) return;
    const matrix = svg.getScreenCTM();
    if (!matrix) return;
    const point = svg.createSVGPoint();
    point.x = event.clientX;
    point.y = event.clientY;
    const local = point.matrixTransform(matrix.inverse());
    const x = Math.min(1, Math.max(0, local.x / natural.width));
    const y = Math.min(1, Math.max(0, local.y / natural.height));
    setCorners((current) => current && current.map((corner, i) => (i === index ? { x, y } : corner)));
    setMessage("Coins modifiés. Appuyez sur « Appliquer les coins » pour redresser.");
  }

  function endDrag() {
    dragRef.current = null;
  }

  const handleRadius = Math.min(natural.width, natural.height) * 0.04;
  const polygon = corners && natural.width
    ? corners.map((corner) => `${corner.x * natural.width},${corner.y * natural.height}`).join(" ")
    : "";

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="#"><span className="brand-mark">E</span><span>E-SCAN</span></a>
        <span className="top-note">Prototype de numérisation</span>
      </header>
      <section className="hero">
        <div className="eyebrow"><span className="pulse" /> TRAITEMENT 100 % LOCAL · SANS CLOUD</div>
        <h1>Vos documents,<br /><em>en toute netteté.</em></h1>
        <p>Importez une photo. E-Scan cherche les bords du document, vous laisse ajuster les 4 coins, puis corrige la perspective directement dans votre navigateur.</p>
        <div className="engine-status"><span className={opencvReady ? "status-dot ready" : "status-dot"} />{opencvReady ? "Moteur OpenCV prêt" : opencvError ? "Moteur indisponible — rechargez la page" : "Chargement du moteur de traitement…"}</div>
      </section>
      <section className="workspace">
        <div className="workspace-head">
          <div><span className="step">01</span><h2>Importer ou capturer un document</h2></div>
          <span className="privacy"><span>⌑</span> Image traitée dans le navigateur</span>
        </div>
        <div className="source-grid">
          <label className="upload-zone">
            <input
              type="file"
              accept="image/*"
              onChange={(event) => {
                importImage(event.target.files?.[0]);
                event.currentTarget.value = "";
              }}
            />
            <span className="upload-icon">＋</span>
            <strong>{sourceUrl ? "Choisir une autre image" : "Choisir depuis l’appareil"}</strong>
            <span>Stockage local / galerie (JPG, PNG…)</span>
          </label>
          <button
            type="button"
            className="upload-zone camera-trigger"
            onClick={() => void startCamera()}
          >
            <span className="upload-icon">⌖</span>
            <strong>Prendre une photo</strong>
            <span>Caméra du téléphone ou webcam en direct</span>
          </button>
        </div>
        <input
          ref={nativeCameraInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          style={{ display: "none" }}
          onChange={(event) => {
            importImage(event.target.files?.[0]);
            event.currentTarget.value = "";
          }}
        />
        {cameraOpen && (
          <div className="camera-panel">
            <div className="preview-heading">
              <span>CAMÉRA EN DIRECT</span>
              <small>Cadrez la feuille entière dans le viseur</small>
            </div>
            <div className="camera-stage">
              <video ref={videoRef} autoPlay playsInline muted />
              <div className="camera-guide" aria-hidden="true" />
            </div>
            {cameraError && <p className="feedback camera-error" role="alert">{cameraError}</p>}
            <div className="actions">
              <button type="button" className="primary-button" onClick={captureCameraPhoto} disabled={Boolean(cameraError)}>
                Capturer la photo
              </button>
              <button type="button" className="secondary-button" onClick={switchCamera}>
                Changer de caméra
              </button>
              <button type="button" className="secondary-button" onClick={() => nativeCameraInputRef.current?.click()}>
                Appareil photo natif
              </button>
              <button type="button" className="secondary-button" onClick={closeCamera}>
                Fermer
              </button>
            </div>
          </div>
        )}
        {sourceUrl && <>
          <div className="file-line"><span className="file-symbol">▧</span><span>{fileName}</span><button onClick={resetImage}>Retirer</button></div>
          <div className="compare-grid">
            <article className="preview-card">
              <div className="preview-heading"><span>ORIGINAL</span><small>{corners ? "Déplacez les points verts" : "Image source"}</small></div>
              <div className="image-stage">
                <div style={{ position: "relative", width: "100%", height: "100%" }}>
                  <img
                    ref={imageRef}
                    src={sourceUrl}
                    alt="Document original importé"
                    style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain" }}
                    onLoad={(event) => {
                      setNatural({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight });
                      setMessage("Image prête. Lancez la détection du document.");
                    }}
                  />
                  {corners && natural.width > 0 && (
                    <svg
                      ref={overlayRef}
                      viewBox={`0 0 ${natural.width} ${natural.height}`}
                      style={{ position: "absolute", inset: 0, width: "100%", height: "100%", touchAction: "none" }}
                      onPointerMove={moveDrag}
                      onPointerUp={endDrag}
                      onPointerCancel={endDrag}
                    >
                      <polygon points={polygon} fill="#b9f36b22" stroke="#b9f36b" strokeWidth={2} vectorEffect="non-scaling-stroke" />
                      {corners.map((corner, index) => (
                        <g key={index}>
                          <circle cx={corner.x * natural.width} cy={corner.y * natural.height} r={handleRadius * 1.8} fill="transparent" style={{ cursor: "grab" }} onPointerDown={(event) => startDrag(index, event)} />
                          <circle cx={corner.x * natural.width} cy={corner.y * natural.height} r={handleRadius} fill="#b9f36b" stroke="#142116" strokeWidth={2} vectorEffect="non-scaling-stroke" pointerEvents="none" />
                        </g>
                      ))}
                    </svg>
                  )}
                </div>
              </div>
            </article>
            <article className="preview-card">
              <div className="preview-heading"><span>RÉSULTAT</span><small>{hasResult ? "Perspective corrigée" : "En attente du traitement"}</small></div>
              <div className="image-stage result-stage">
                <canvas ref={outputRef} className={hasResult ? "result-canvas" : "hidden-canvas"} aria-label="Document corrigé" />
                {!hasResult && <div className="empty-result"><span>✧</span><p>Votre document corrigé<br />apparaîtra ici</p></div>}
              </div>
            </article>
          </div>
          <p className="feedback" role="status" ref={feedbackRef}>{opencvError && !opencvReady ? "Le moteur de numérisation n’a pas pu se charger. Vérifiez la connexion puis rechargez la page." : message}</p>
          <div className="actions">
            <button className="primary-button" onClick={processDocument} disabled={!opencvReady || busy}>{busy ? "Traitement…" : corners ? "✓  Appliquer les coins" : "⌁  Détecter et corriger"}</button>
            {corners && <button className="secondary-button" onClick={() => { setCorners(null); setHasResult(false); setMessage("Coins réinitialisés. Relancez la détection."); }} disabled={busy}>Redétecter</button>}
            <button className="secondary-button" onClick={downloadResult} disabled={!hasResult}>Télécharger le résultat</button>
          </div>
        </>}
        {!sourceUrl && <p className="feedback" role="status">{message}</p>}
      </section>
      <footer><span>E-SCAN · EXCELLENT SCANNER</span><span>Le document original n’est jamais écrasé.</span></footer>
    </main>
  );
}
