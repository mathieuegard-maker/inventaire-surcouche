// src/shared/utils/image-crop.util.ts
// Calculs géométriques purs pour le recadrage de couvertures (coordonnées normalisées 0..1, ratios, rotation ±90°).
// Zéro dépendance DOM/Vue : 100 % testable en unitaire.

export type CropAspectMode = 'free' | '2:3' | '3:4';
export type CropHandle = 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';
export type QuarterTurn = 0 | 90 | 180 | 270;

export interface NormalizedCropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PixelCropBox {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  outWidth: number;
  outHeight: number;
}

const DEFAULT_MIN_NORM = 0.08;
const MAX_EXPORT_DIMENSION = 1200;

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export function rotateQuarterTurn(current: QuarterTurn, delta: 90 | -90): QuarterTurn {
  const next = (((current + delta) % 360) + 360) % 360;
  if (next === 90 || next === 180 || next === 270) return next;
  return 0;
}

export function getRotatedDimensions(
  naturalWidth: number,
  naturalHeight: number,
  rotation: QuarterTurn
): { width: number; height: number } {
  const safeW = Math.max(1, naturalWidth);
  const safeH = Math.max(1, naturalHeight);
  if (rotation === 90 || rotation === 270) {
    return { width: safeH, height: safeW };
  }
  return { width: safeW, height: safeH };
}

export function getAspectRatioValue(mode: CropAspectMode): number | null {
  if (mode === '2:3') return 2 / 3;
  if (mode === '3:4') return 3 / 4;
  return null;
}

/**
 * Construit un rectangle centré dans [0..1] x [0..1] respectant un éventuel ratio pixel cible.
 */
export function createInitialCropRect(
  imageWidth: number,
  imageHeight: number,
  mode: CropAspectMode = 'free',
  insetFraction = 0.04
): NormalizedCropRect {
  const inset = clamp(insetFraction, 0, 0.25);
  const avail = 1 - inset * 2;
  const ratio = getAspectRatioValue(mode);

  if (!ratio) {
    return { x: inset, y: inset, width: avail, height: avail };
  }

  const safeW = Math.max(1, imageWidth);
  const safeH = Math.max(1, imageHeight);
  const imageAspect = safeW / safeH;
  // En coordonnées normalisées : (w * safeW) / (h * safeH) = ratio  <=>  w / h = ratio / imageAspect
  const normRatio = ratio / imageAspect;

  let width = avail;
  let height = width / normRatio;
  if (height > avail) {
    height = avail;
    width = height * normRatio;
  }

  return {
    x: (1 - width) / 2,
    y: (1 - height) / 2,
    width,
    height
  };
}

/**
 * Adapte le cadre existant à un nouveau mode de ratio en conservant son centre autant que possible.
 */
export function applyAspectModeToRect(
  current: NormalizedCropRect,
  imageWidth: number,
  imageHeight: number,
  mode: CropAspectMode
): NormalizedCropRect {
  const ratio = getAspectRatioValue(mode);
  if (!ratio) {
    return clampCropRect(current);
  }

  const safeW = Math.max(1, imageWidth);
  const safeH = Math.max(1, imageHeight);
  const normRatio = ratio / (safeW / safeH);

  const cx = current.x + current.width / 2;
  const cy = current.y + current.height / 2;

  // Conserve une surface visuelle similaire au cadre actuel tout en respectant les bornes [0..1]
  let width = current.width;
  let height = width / normRatio;
  if (height > 1) {
    height = 1;
    width = height * normRatio;
  }
  if (width > 1) {
    width = 1;
    height = width / normRatio;
  }

  const minH = Math.min(1, DEFAULT_MIN_NORM);
  const minW = Math.min(1, DEFAULT_MIN_NORM);
  if (width < minW) {
    width = minW;
    height = width / normRatio;
    if (height > 1) {
      height = 1;
      width = height * normRatio;
    }
  }
  if (height < minH) {
    height = minH;
    width = height * normRatio;
    if (width > 1) {
      width = 1;
      height = width / normRatio;
    }
  }

  const x = clamp(cx - width / 2, 0, Math.max(0, 1 - width));
  const y = clamp(cy - height / 2, 0, Math.max(0, 1 - height));
  return { x, y, width, height };
}

export function clampCropRect(rect: NormalizedCropRect, minSizeNorm = DEFAULT_MIN_NORM): NormalizedCropRect {
  const width = clamp(rect.width, Math.min(1, minSizeNorm), 1);
  const height = clamp(rect.height, Math.min(1, minSizeNorm), 1);
  const x = clamp(rect.x, 0, Math.max(0, 1 - width));
  const y = clamp(rect.y, 0, Math.max(0, 1 - height));
  return { x, y, width, height };
}

export function moveCropRect(
  start: NormalizedCropRect,
  dxNorm: number,
  dyNorm: number
): NormalizedCropRect {
  const width = clamp(start.width, 0.01, 1);
  const height = clamp(start.height, 0.01, 1);
  return {
    x: clamp(start.x + dxNorm, 0, Math.max(0, 1 - width)),
    y: clamp(start.y + dyNorm, 0, Math.max(0, 1 - height)),
    width,
    height
  };
}

/**
 * Redimensionne le rectangle depuis n'importe quelle poignée (4 coins + 4 bords),
 * en maintenant exactement le ratio cible lorsqu'il est verrouillé.
 */
export function resizeCropRect(params: {
  start: NormalizedCropRect;
  handle: Exclude<CropHandle, 'move'>;
  dxNorm: number;
  dyNorm: number;
  imageWidth: number;
  imageHeight: number;
  aspectRatio: number | null;
  minSizeNorm?: number;
}): NormalizedCropRect {
  const { start, handle, dxNorm, dyNorm, imageWidth, imageHeight, aspectRatio } = params;
  const minSize = clamp(params.minSizeNorm ?? DEFAULT_MIN_NORM, 0.02, 0.5);

  const left0 = start.x;
  const top0 = start.y;
  const right0 = start.x + start.width;
  const bottom0 = start.y + start.height;

  // Mode libre : chaque bord bouge indépendamment dans [0..1]
  if (!aspectRatio) {
    let left = left0;
    let right = right0;
    let top = top0;
    let bottom = bottom0;

    if (handle.includes('w')) {
      left = clamp(left0 + dxNorm, 0, right0 - minSize);
    }
    if (handle.includes('e')) {
      right = clamp(right0 + dxNorm, left0 + minSize, 1);
    }
    if (handle.includes('n')) {
      top = clamp(top0 + dyNorm, 0, bottom0 - minSize);
    }
    if (handle.includes('s')) {
      bottom = clamp(bottom0 + dyNorm, top0 + minSize, 1);
    }

    return {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top
    };
  }

  // Mode ratio verrouillé : maintien strict de (w / h) = normRatio
  const safeW = Math.max(1, imageWidth);
  const safeH = Math.max(1, imageHeight);
  const normRatio = aspectRatio / (safeW / safeH);

  // Poignées de bord (n / s / e / w) : ancre le bord opposé et centre l'axe perpendiculaire
  if (handle === 'e' || handle === 'w') {
    const anchorX = handle === 'e' ? left0 : right0;
    const rawW = handle === 'e' ? right0 + dxNorm - anchorX : anchorX - (left0 + dxNorm);
    const maxWByX = handle === 'e' ? 1 - anchorX : anchorX;
    const maxWByH = normRatio; // car height <= 1
    const maxW = Math.min(maxWByX, maxWByH);
    const minW = Math.min(maxW, Math.max(minSize, minSize * normRatio));
    const width = clamp(rawW, minW, maxW);
    const height = width / normRatio;
    const cy = (top0 + bottom0) / 2;
    const x = handle === 'e' ? anchorX : anchorX - width;
    const y = clamp(cy - height / 2, 0, Math.max(0, 1 - height));
    return { x, y, width, height };
  }

  if (handle === 'n' || handle === 's') {
    const anchorY = handle === 's' ? top0 : bottom0;
    const rawH = handle === 's' ? bottom0 + dyNorm - anchorY : anchorY - (top0 + dyNorm);
    const maxHByY = handle === 's' ? 1 - anchorY : anchorY;
    const maxHByW = 1 / normRatio; // car width <= 1
    const maxH = Math.min(maxHByY, maxHByW);
    const minH = Math.min(maxH, Math.max(minSize, minSize / normRatio));
    const height = clamp(rawH, minH, maxH);
    const width = height * normRatio;
    const cx = (left0 + right0) / 2;
    const x = clamp(cx - width / 2, 0, Math.max(0, 1 - width));
    const y = handle === 's' ? anchorY : anchorY - height;
    return { x, y, width, height };
  }

  // Poignées de coin (nw / ne / se / sw) : ancre le coin opposé
  const isEast = handle === 'ne' || handle === 'se';
  const isSouth = handle === 'se' || handle === 'sw';
  const anchorX = isEast ? left0 : right0;
  const anchorY = isSouth ? top0 : bottom0;

  const candW = isEast ? right0 + dxNorm - anchorX : anchorX - (left0 + dxNorm);
  const candH = isSouth ? bottom0 + dyNorm - anchorY : anchorY - (top0 + dyNorm);

  // Choisit l'axe ayant le plus grand mouvement relatif pour une sensation naturelle
  const widthFromH = candH * normRatio;
  const rawWidth = Math.abs(candW - start.width) >= Math.abs(widthFromH - start.width) ? candW : widthFromH;

  const maxWByX = isEast ? 1 - anchorX : anchorX;
  const maxHByY = isSouth ? 1 - anchorY : anchorY;
  const maxW = Math.min(maxWByX, maxHByY * normRatio);
  const minW = Math.min(maxW, Math.max(minSize, minSize * normRatio));

  const width = clamp(rawWidth, minW, maxW);
  const height = width / normRatio;

  const x = isEast ? anchorX : anchorX - width;
  const y = isSouth ? anchorY : anchorY - height;
  return { x, y, width, height };
}

/**
 * Traduit le cadre normalisé en coordonnées pixels source + dimensions d'export bornées (<= 1200 px).
 */
export function computePixelCropBox(
  rect: NormalizedCropRect,
  rotatedWidth: number,
  rotatedHeight: number,
  maxExportDimension = MAX_EXPORT_DIMENSION
): PixelCropBox {
  const safeW = Math.max(1, Math.round(rotatedWidth));
  const safeH = Math.max(1, Math.round(rotatedHeight));
  const clamped = clampCropRect(rect, 0.01);

  const sx = clamp(Math.round(clamped.x * safeW), 0, safeW - 1);
  const sy = clamp(Math.round(clamped.y * safeH), 0, safeH - 1);
  const sw = clamp(Math.round(clamped.width * safeW), 1, safeW - sx);
  const sh = clamp(Math.round(clamped.height * safeH), 1, safeH - sy);

  const longest = Math.max(sw, sh);
  const scale = longest > maxExportDimension ? maxExportDimension / longest : 1;
  const outWidth = Math.max(1, Math.round(sw * scale));
  const outHeight = Math.max(1, Math.round(sh * scale));

  return { sx, sy, sw, sh, outWidth, outHeight };
}
