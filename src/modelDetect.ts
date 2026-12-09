import * as ort from "onnxruntime-web/wasm";
import { orderCorners } from "./detect";
import type { Point } from "./detect";

const MODEL_INPUT_SIZE = 256;
const HEATMAP_THRESHOLD = 0.3;

let sessionPromise: Promise<ort.InferenceSession> | null = null;

function getSession(): Promise<ort.InferenceSession> {
  if (!sessionPromise) {
    const base = import.meta.env.BASE_URL || "/";
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.wasmPaths = `${base}ort/`;
    const modelUrl = `${base}models/lcnet100_h_e_bifpn_256_fp32.onnx`;
    sessionPromise = ort.InferenceSession.create(modelUrl, {
      executionProviders: ["wasm"]
    }).catch((error) => {
      sessionPromise = null;
      throw error;
    });
  }
  return sessionPromise;
}

/** Précharge le modèle ONNX local en arrière-plan sans bloquer l'interface. */
export function warmupCornerModel(): void {
  void getSession().catch(() => {
    // Le repli OpenCV reste disponible si le modèle ne charge pas.
  });
}

function extractCornerFromHeatmap(
  data: Float32Array,
  offset: number,
  width: number,
  height: number
): Point | null {
  let maxVal = 0;
  for (let i = 0; i < width * height; i += 1) {
    const v = data[offset + i];
    if (v > maxVal) maxVal = v;
  }
  if (maxVal < HEATMAP_THRESHOLD) return null;

  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let bestCount = 0;
  let bestCx = 0;
  let bestCy = 0;

  for (let start = 0; start < width * height; start += 1) {
    if (visited[start] || data[offset + start] < HEATMAP_THRESHOLD) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;

    let sumX = 0;
    let sumY = 0;
    let sumW = 0;
    let count = 0;

    while (head < tail) {
      const idx = queue[head++];
      const x = idx % width;
      const y = (idx - x) / width;
      const w = data[offset + idx];
      sumX += (x + 0.5) * w;
      sumY += (y + 0.5) * w;
      sumW += w;
      count += 1;

      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= height) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= width) continue;
          const nIdx = ny * width + nx;
          if (!visited[nIdx] && data[offset + nIdx] >= HEATMAP_THRESHOLD) {
            visited[nIdx] = 1;
            queue[tail++] = nIdx;
          }
        }
      }
    }

    if (count > bestCount && sumW > 0) {
      bestCount = count;
      bestCx = sumX / sumW;
      bestCy = sumY / sumW;
    }
  }

  if (bestCount === 0) return null;
  return {
    x: Math.min(1, Math.max(0, bestCx / width)),
    y: Math.min(1, Math.max(0, bestCy / height))
  };
}

function isValidNormalizedQuad(points: Point[]): boolean {
  if (points.length !== 4) return false;
  let area2 = 0;
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % 4];
    const c = points[(i + 2) % 4];
    area2 += a.x * b.y - b.x * a.y;

    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const bcx = c.x - b.x;
    const bcy = c.y - b.y;
    const cross = abx * bcy - aby * bcx;
    if (Math.abs(cross) < 1e-5) return false;
    const currentSign = Math.sign(cross);
    if (sign === 0) sign = currentSign;
    else if (currentSign !== sign) return false;
  }
  const area = Math.abs(area2) / 2;
  return area >= 0.04 && area <= 0.998;
}

/**
 * Détecte les 4 coins normalisés ([0..1]) avec le modèle local DocAligner
 * (ONNX Runtime Web). Retourne `null` si le modèle n'est pas confiant sur
 * les 4 coins pour permettre un repli propre sur OpenCV.
 */
export async function detectCornersWithModel(image: HTMLImageElement): Promise<Point[] | null> {
  let inputTensor: ort.Tensor | undefined;
  let outputs: ort.InferenceSession.OnnxValueMapType | undefined;
  try {
    const session = await getSession();
    const canvas = document.createElement("canvas");
    canvas.width = MODEL_INPUT_SIZE;
    canvas.height = MODEL_INPUT_SIZE;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE);
    const rgba = ctx.getImageData(0, 0, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE).data;

    // DocAligner attend une image BGR normalisée dans [0, 1] au format NCHW.
    const hw = MODEL_INPUT_SIZE * MODEL_INPUT_SIZE;
    const bgrPlanar = new Float32Array(3 * hw);
    for (let i = 0; i < hw; i += 1) {
      const p = i * 4;
      bgrPlanar[i] = rgba[p + 2] / 255;
      bgrPlanar[hw + i] = rgba[p + 1] / 255;
      bgrPlanar[2 * hw + i] = rgba[p] / 255;
    }

    inputTensor = new ort.Tensor("float32", bgrPlanar, [1, 3, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE]);
    outputs = await session.run({ [session.inputNames[0]]: inputTensor });
    const heatmap = outputs[session.outputNames[0]];
    const dims = heatmap.dims;
    if (dims.length !== 4 || dims[1] < 4) return null;

    const hmH = Number(dims[2]);
    const hmW = Number(dims[3]);
    const data = heatmap.data as Float32Array;
    const corners: Point[] = [];
    for (let c = 0; c < 4; c += 1) {
      const pt = extractCornerFromHeatmap(data, c * hmH * hmW, hmW, hmH);
      if (!pt) return null;
      corners.push(pt);
    }

    const ordered = orderCorners(corners);
    return isValidNormalizedQuad(ordered) ? ordered : null;
  } catch (error) {
    console.warn("DocAligner local model fallback:", error);
    return null;
  } finally {
    inputTensor?.dispose();
    if (outputs) {
      for (const key of Object.keys(outputs)) {
        outputs[key]?.dispose();
      }
    }
  }
}
