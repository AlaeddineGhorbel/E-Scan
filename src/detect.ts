export type Point = { x: number; y: number };
export type OpenCV = any;
export type Method = "edges" | "background" | "default";

export function orderCorners(points: Point[]): Point[] {
  // Tri angulaire autour du centre : évite les doublons fréquents de la
  // méthode min/max (x+y, y-x) sur les documents fortement inclinés.
  const center = points.reduce(
    (sum, point) => ({ x: sum.x + point.x / 4, y: sum.y + point.y / 4 }),
    { x: 0, y: 0 }
  );
  const ordered = [...points].sort(
    (a, b) => Math.atan2(a.y - center.y, a.x - center.x) -
              Math.atan2(b.y - center.y, b.x - center.x)
  );
  const start = ordered.reduce(
    (best, point, index) =>
      point.x + point.y < ordered[best].x + ordered[best].y ? index : best,
    0
  );
  return [...ordered.slice(start), ...ordered.slice(0, start)];
}

function quadArea(q: Point[]): number {
  let sum = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

function plausibleQuad(points: Point[], width: number, height: number): boolean {
  const sides = points.map((point, index) => {
    const next = points[(index + 1) % 4];
    return Math.hypot(next.x - point.x, next.y - point.y);
  });
  if (Math.min(...sides) < Math.min(width, height) * 0.12) return false;

  // Écarte les quadrilatères dégénérés (fragments, reflets et objets fins).
  for (let i = 0; i < 4; i += 1) {
    const previous = points[(i + 3) % 4];
    const current = points[i];
    const next = points[(i + 1) % 4];
    const ax = previous.x - current.x;
    const ay = previous.y - current.y;
    const bx = next.x - current.x;
    const by = next.y - current.y;
    const cosine = (ax * bx + ay * by) /
      (Math.hypot(ax, ay) * Math.hypot(bx, by));
    const angle = Math.acos(Math.max(-1, Math.min(1, cosine))) * 180 / Math.PI;
    if (!Number.isFinite(angle) || angle < 22 || angle > 158) return false;
  }

  const ratio = Math.max((sides[0] + sides[2]) / 2, (sides[1] + sides[3]) / 2) /
                Math.max(1, Math.min((sides[0] + sides[2]) / 2, (sides[1] + sides[3]) / 2));
  if (ratio > 3.2) return false;

  const areaRatio = quadArea(points) / (width * height);
  return areaRatio >= 0.08 && areaRatio <= 0.985;
}

function odd(value: number): number {
  const rounded = Math.max(3, Math.round(value));
  return rounded % 2 === 0 ? rounded + 1 : rounded;
}

function quantile75(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = Uint8Array.from(values).sort();
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.75))];
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = Uint8Array.from(values).sort();
  return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Convertit `source` (RGBA) en image Lab (3 canaux Uint8).
 */
function toLab(cv: OpenCV, source: OpenCV): OpenCV {
  const rgb = new cv.Mat();
  const blur = new cv.Mat();
  const lab = new cv.Mat();
  try {
    cv.cvtColor(source, rgb, cv.COLOR_RGBA2RGB);
    cv.GaussianBlur(rgb, blur, new cv.Size(5, 5), 0);
    cv.cvtColor(blur, lab, cv.COLOR_RGB2Lab);
    return lab;
  } catch (error) {
    lab.delete();
    throw error;
  } finally {
    rgb.delete();
    blur.delete();
  }
}

type BoundaryMetrics = {
  isShadow: boolean;
  interiorCutPenalty: number;
};

/**
 * Analyse les bandes intérieures et extérieures autour des 4 côtés d'un
 * quadrilatère candidat pour :
 * 1) rejeter une ombre portée encadrée sur une feuille claire ;
 * 2) pénaliser un sous-cadre qui coupe à travers une feuille (papier clair des
 *    deux côtés d'un bord).
 */
function analyzeBoundary(lab: OpenCV, ordered: Point[]): BoundaryMetrics {
  const w = lab.cols;
  const h = lab.rows;
  const data = lab.data as Uint8Array;
  const center = ordered.reduce(
    (sum, point) => ({ x: sum.x + point.x / 4, y: sum.y + point.y / 4 }),
    { x: 0, y: 0 }
  );
  const offset = Math.max(6, Math.round(0.02 * Math.min(w, h)));
  const borderMargin = Math.max(4, Math.round(0.012 * Math.min(w, h)));

  const insideL: number[] = [];
  const outsideL: number[] = [];
  const insideA: number[] = [];
  const outsideA: number[] = [];
  const insideB: number[] = [];
  const outsideB: number[] = [];
  let darkerSides = 0;
  let visibleSides = 0;
  let interiorPaperCuts = 0;

  for (let side = 0; side < 4; side += 1) {
    const p1 = ordered[side];
    const p2 = ordered[(side + 1) % 4];
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy);
    if (len < 12) continue;

    // Normale pointant vers l'extérieur du quadrilatère.
    let nx = dy / len;
    let ny = -dx / len;
    const midX = (p1.x + p2.x) / 2;
    const midY = (p1.y + p2.y) / 2;
    if (nx * (midX - center.x) + ny * (midY - center.y) < 0) {
      nx = -nx;
      ny = -ny;
    }

    const sideInL: number[] = [];
    const sideOutL: number[] = [];
    const sideInA: number[] = [];
    const sideOutA: number[] = [];
    const sideInB: number[] = [];
    const sideOutB: number[] = [];
    const steps = 11;
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      const bx = p1.x + dx * t;
      const by = p1.y + dy * t;
      const ix = Math.round(bx - nx * offset);
      const iy = Math.round(by - ny * offset);
      const ox = Math.round(bx + nx * offset);
      const oy = Math.round(by + ny * offset);
      if (ix < 0 || ix >= w || iy < 0 || iy >= h) continue;
      if (ox < borderMargin || ox >= w - borderMargin || oy < borderMargin || oy >= h - borderMargin) continue;

      const ip = (iy * w + ix) * 3;
      const op = (oy * w + ox) * 3;
      sideInL.push(data[ip]);
      sideOutL.push(data[op]);
      sideInA.push(data[ip + 1]);
      sideOutA.push(data[op + 1]);
      sideInB.push(data[ip + 2]);
      sideOutB.push(data[op + 2]);

      insideL.push(data[ip]);
      outsideL.push(data[op]);
      insideA.push(data[ip + 1]);
      outsideA.push(data[op + 1]);
      insideB.push(data[ip + 2]);
      outsideB.push(data[op + 2]);
    }

    if (sideInL.length >= 4) {
      visibleSides += 1;
      const in75 = quantile75(sideInL);
      const out75 = quantile75(sideOutL);
      if (in75 + 10 < out75) {
        darkerSides += 1;
      }
      // Si l'extérieur immédiat d'un côté est aussi clair que du papier et
      // que le contraste couleur reste modéré, ce côté coupe probablement la
      // page en deux (ex. ombre diagonale ou bord de tableau imprimé).
      const sideChroma = Math.hypot(
        median(sideInA) - median(sideOutA),
        median(sideInB) - median(sideOutB)
      );
      if (out75 > 135 && in75 > 135 && sideChroma < 16 && Math.abs(in75 - out75) < 55) {
        interiorPaperCuts += 1;
      }
    }
  }

  if (visibleSides === 0 || insideL.length < 8) {
    return { isShadow: false, interiorCutPenalty: 1 };
  }

  const inPaperL = quantile75(insideL);
  const outPaperL = quantile75(outsideL);
  const chromaDiff = Math.hypot(
    median(insideA) - median(outsideA),
    median(insideB) - median(outsideB)
  );

  const isShadow =
    outPaperL > 130 &&
    inPaperL + 12 < outPaperL &&
    chromaDiff < 18 &&
    darkerSides >= Math.ceil(visibleSides / 2);

  const interiorCutPenalty = interiorPaperCuts > 0
    ? Math.max(0.45, 1 - interiorPaperCuts * 0.25)
    : 1;

  return { isShadow, interiorCutPenalty };
}

/**
 * Calcule un score géométrique + contraste papier pour départager les candidats.
 */
function scoreQuad(lab: OpenCV, ordered: Point[], boundary: BoundaryMetrics): number {
  const w = lab.cols;
  const h = lab.rows;
  const fill = quadArea(ordered) / (w * h);
  const sides = ordered.map((point, index) => {
    const next = ordered[(index + 1) % 4];
    return Math.hypot(next.x - point.x, next.y - point.y);
  });
  const balance =
    (Math.min(sides[0], sides[2]) / Math.max(sides[0], sides[2])) *
    (Math.min(sides[1], sides[3]) / Math.max(sides[1], sides[3]));

  const xs = ordered.map((point) => point.x);
  const ys = ordered.map((point) => point.y);
  const touchingEdges =
    (Math.min(...xs) <= 2 ? 1 : 0) +
    (Math.min(...ys) <= 2 ? 1 : 0) +
    (Math.max(...xs) >= w - 3 ? 1 : 0) +
    (Math.max(...ys) >= h - 3 ? 1 : 0);
  if (touchingEdges === 4 && fill > 0.965) return 0;
  const edgePenalty = touchingEdges >= 3 ? 0.85 : 1;

  const data = lab.data as Uint8Array;
  const borderSampleL: number[] = [];
  const centerSampleL: number[] = [];
  const minX = Math.max(0, Math.min(...xs));
  const maxX = Math.min(w - 1, Math.max(...xs));
  const minY = Math.max(0, Math.min(...ys));
  const maxY = Math.min(h - 1, Math.max(...ys));
  for (let y = Math.round(minY + (maxY - minY) * 0.2); y <= Math.round(minY + (maxY - minY) * 0.8); y += Math.max(4, Math.round(h / 40))) {
    for (let x = Math.round(minX + (maxX - minX) * 0.2); x <= Math.round(minX + (maxX - minX) * 0.8); x += Math.max(4, Math.round(w / 40))) {
      centerSampleL.push(data[(y * w + x) * 3]);
    }
  }
  const strip = Math.max(2, Math.round(0.015 * Math.min(w, h)));
  for (let y = 0; y < h; y += 3) {
    for (let x = 0; x < w; x += 3) {
      if (x < strip || x >= w - strip || y < strip || y >= h - strip) {
        borderSampleL.push(data[(y * w + x) * 3]);
      }
    }
  }
  const contrastBonus =
    quantile75(centerSampleL) > median(borderSampleL) + 12 ? 1.15 : 1;

  return Math.sqrt(fill) *
    (0.6 + 0.4 * balance) *
    edgePenalty *
    contrastBonus *
    boundary.interiorCutPenalty;
}

/**
 * Stratégie 1 : bords nets (Canny avec fermeture préalable du texte et
 * fermeture des petits écarts sur le contour externe).
 */
function detectByEdges(cv: OpenCV, source: OpenCV, lab: OpenCV): Point[] | null {
  let gray: OpenCV | undefined;
  let blurred: OpenCV | undefined;
  let textSuppressed: OpenCV | undefined;
  let edgeCloseKernel: OpenCV | undefined;
  let textKernel: OpenCV | undefined;
  let bestCorners: Point[] | null = null;
  let bestScore = 0;
  const temporary: OpenCV[] = [];

  try {
    gray = new cv.Mat();
    blurred = new cv.Mat();
    textSuppressed = new cv.Mat();
    edgeCloseKernel = cv.Mat.ones(5, 5, cv.CV_8U);
    const closeSize = odd(Math.min(source.cols, source.rows) * 0.014);
    textKernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(closeSize, closeSize));

    cv.cvtColor(source, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blurred, new cv.Size(5, 5), 0);
    cv.morphologyEx(blurred, textSuppressed, cv.MORPH_CLOSE, textKernel);

    const strategies: Array<(output: OpenCV) => void> = [
      (output) => cv.Canny(textSuppressed, output, 40, 120),
      (output) => cv.Canny(textSuppressed, output, 70, 180),
      (output) => cv.Canny(blurred, output, 45, 135),
      (output) => {
        const limit = Math.max(3, Math.min(31, Math.min(source.cols, source.rows) - (Math.min(source.cols, source.rows) % 2 === 0 ? 1 : 0)));
        const blockSize = Math.max(3, limit % 2 === 0 ? limit - 1 : limit);
        cv.adaptiveThreshold(
          blurred, output, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C,
          cv.THRESH_BINARY, blockSize, 10
        );
      }
    ];

    for (const makeMask of strategies) {
      const mask = new cv.Mat();
      const closed = new cv.Mat();
      const contours = new cv.MatVector();
      const hierarchy = new cv.Mat();
      temporary.push(mask, closed, contours, hierarchy);

      makeMask(mask);
      cv.morphologyEx(mask, closed, cv.MORPH_CLOSE, edgeCloseKernel);
      cv.findContours(closed, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

      for (let i = 0; i < contours.size(); i += 1) {
        const contour = contours.get(i);
        const approx = new cv.Mat();
        try {
          const area = Math.abs(cv.contourArea(contour));
          const imageArea = source.cols * source.rows;
          if (area < imageArea * 0.08 || area > imageArea * 0.985) continue;

          const perimeter = cv.arcLength(contour, true);
          cv.approxPolyDP(contour, approx, 0.018 * perimeter, true);
          if (approx.rows !== 4 || !cv.isContourConvex(approx)) continue;

          const points = Array.from({ length: 4 }, (_, index) => ({
            x: approx.intAt(index, 0),
            y: approx.intAt(index, 1)
          }));
          const ordered = orderCorners(points);
          const unique = new Set(ordered.map((point) => `${point.x},${point.y}`));
          if (unique.size !== 4 || !plausibleQuad(ordered, source.cols, source.rows)) continue;

          const boundary = analyzeBoundary(lab, ordered);
          if (boundary.isShadow) continue;

          const score = scoreQuad(lab, ordered, boundary);
          if (score > bestScore) {
            bestScore = score;
            bestCorners = ordered;
          }
        } finally {
          approx.delete();
          contour.delete();
        }
      }
    }
    return bestCorners;
  } finally {
    temporary.forEach((mat) => { try { mat.delete(); } catch { /* déjà libéré */ } });
    [gray, blurred, textSuppressed, edgeCloseKernel, textKernel].forEach((mat) => {
      if (mat) { try { mat.delete(); } catch { /* déjà libéré */ } }
    });
  }
}

/**
 * Stratégie 2 : sépare la feuille du fond via la couleur Lab de la bordure.
 * Teste à la fois une distance compressée (`sqrt`, qui évite qu'une ombre sur
 * la feuille ne scinde le document lors du seuillage d'Otsu) et une distance
 * linéaire pour les fonds à faible contraste.
 */
function detectByBackground(cv: OpenCV, lab: OpenCV): Point[] | null {
  const owned: OpenCV[] = [];
  const keep = <T,>(mat: T): T => { owned.push(mat); return mat; };
  try {
    const w = lab.cols;
    const h = lab.rows;
    const data = lab.data as Uint8Array;
    const strip = Math.max(3, Math.round(0.018 * Math.min(w, h)));
    const samples: number[][] = [[], [], []];
    const centerL: number[] = [];

    for (let y = 0; y < h; y += 1) {
      const edgeRow = y < strip || y >= h - strip;
      const inCenterY = y > h * 0.25 && y < h * 0.75;
      for (let x = 0; x < w; x += 1) {
        const index = (y * w + x) * 3;
        if (edgeRow || x < strip || x >= w - strip) {
          samples[0].push(data[index]);
          samples[1].push(data[index + 1]);
          samples[2].push(data[index + 2]);
        } else if (inCenterY && x > w * 0.25 && x < w * 0.75 && (x + y) % 4 === 0) {
          centerL.push(data[index]);
        }
      }
    }

    const background = samples.map((values) => median(values));
    // Si la bordure est déjà aussi claire que le papier central (document plein
    // cadre), la soustraction de fond risque d'isoler une ombre sur la feuille.
    const borderIsLightPaper = background[0] > 165 && background[0] >= quantile75(centerL) - 14;
    if (borderIsLightPaper) {
      return null;
    }

    const compressedDist = keep(new cv.Mat(h, w, cv.CV_8UC1));
    const linearDist = keep(new cv.Mat(h, w, cv.CV_8UC1));
    const outCompressed = compressedDist.data as Uint8Array;
    const outLinear = linearDist.data as Uint8Array;
    for (let i = 0, p = 0; i < w * h; i += 1, p += 3) {
      const dl = (data[p] - background[0]) * 0.7;
      const da = data[p + 1] - background[1];
      const db = (data[p + 2] - background[2]) * 1.22;
      const dist = Math.sqrt(dl * dl + da * da + db * db);
      outCompressed[i] = Math.min(255, Math.round(Math.sqrt(dist) * 24));
      outLinear[i] = Math.min(255, Math.round(dist * 4));
    }

    const small = Math.min(w, h);
    const closeKernel = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(0.045 * small), odd(0.045 * small))));
    const openKernel = keep(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(odd(0.018 * small), odd(0.018 * small))));

    let best: Point[] | null = null;
    let bestScore = 0;

    for (const distanceMap of [compressedDist, linearDist]) {
      const mask = keep(new cv.Mat());
      cv.threshold(distanceMap, mask, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      const cleaned = keep(new cv.Mat());
      cv.morphologyEx(mask, cleaned, cv.MORPH_CLOSE, closeKernel);
      cv.morphologyEx(cleaned, cleaned, cv.MORPH_OPEN, openKernel);

      const contours = keep(new cv.MatVector());
      const hierarchy = keep(new cv.Mat());
      cv.findContours(cleaned, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);

      for (let i = 0; i < contours.size(); i += 1) {
        const contour = contours.get(i);
        const hull = new cv.Mat();
        try {
          const contourArea = Math.abs(cv.contourArea(contour));
          if (contourArea < 0.05 * w * h || contourArea > 0.985 * w * h) continue;
          cv.convexHull(contour, hull, false, true);
          const perimeter = cv.arcLength(hull, true);
          let candidate: Point[] | null = null;
          for (let eps = 0.008; eps <= 0.075 && !candidate; eps += 0.004) {
            const approx = new cv.Mat();
            try {
              cv.approxPolyDP(hull, approx, eps * perimeter, true);
              if (approx.rows === 4 && cv.isContourConvex(approx)) {
                candidate = Array.from({ length: 4 }, (_, index) => ({
                  x: approx.intAt(index, 0),
                  y: approx.intAt(index, 1)
                }));
              }
            } finally {
              approx.delete();
            }
          }
          if (!candidate) {
            const rect = cv.minAreaRect(hull);
            candidate = (cv.RotatedRect.points(rect) as Point[]).map((point) => ({ x: point.x, y: point.y }));
          }

          const ordered = orderCorners(candidate);
          if (!plausibleQuad(ordered, w, h)) continue;
          const boundary = analyzeBoundary(lab, ordered);
          if (boundary.isShadow) continue;

          const score = scoreQuad(lab, ordered, boundary);
          if (score > bestScore) {
            bestScore = score;
            best = ordered;
          }
        } finally {
          hull.delete();
          contour.delete();
        }
      }
    }
    return best;
  } finally {
    owned.forEach((mat) => { try { mat.delete(); } catch { /* déjà libéré */ } });
  }
}

/** Cadre par défaut : l'image presque entière, que l'utilisateur ajustera. */
function defaultCorners(width: number, height: number): Point[] {
  const mx = width * 0.06;
  const my = height * 0.06;
  return [
    { x: mx, y: my },
    { x: width - mx, y: my },
    { x: width - mx, y: height - my },
    { x: mx, y: height - my }
  ];
}

/**
 * Cherche les quatre coins du document. `source` est une image RGBA ; la
 * recherche se fait sur une copie réduite (1000 px) puis les coins sont
 * ramenés à la résolution de `source`.
 */
export function findCorners(cv: OpenCV, source: OpenCV): { corners: Point[]; method: Method } {
  const scale = Math.min(1, 1000 / Math.max(source.cols, source.rows));
  let small: OpenCV = source;
  let owned = false;
  if (scale < 1) {
    small = new cv.Mat();
    owned = true;
    cv.resize(
      source, small,
      new cv.Size(Math.round(source.cols * scale), Math.round(source.rows * scale)),
      0, 0, cv.INTER_AREA
    );
  }
  let lab: OpenCV | undefined;
  try {
    lab = toLab(cv, small);
    const back = (points: Point[]) => points.map((p) => ({ x: p.x / scale, y: p.y / scale }));
    const edges = detectByEdges(cv, small, lab);
    const background = detectByBackground(cv, lab);

    if (edges && background) {
      const edgeScore = scoreQuad(lab, edges, analyzeBoundary(lab, edges));
      const bgScore = scoreQuad(lab, background, analyzeBoundary(lab, background));
      if (bgScore > edgeScore * 1.05) return { corners: back(background), method: "background" };
      return { corners: back(edges), method: "edges" };
    }
    if (edges) return { corners: back(edges), method: "edges" };
    if (background) return { corners: back(background), method: "background" };
    return { corners: defaultCorners(source.cols, source.rows), method: "default" };
  } finally {
    if (lab) lab.delete();
    if (owned) small.delete();
  }
}
