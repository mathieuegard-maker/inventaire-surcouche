// src/shared/utils/image-crop.util.test.ts
import { describe, expect, it } from 'vitest';
import {
  applyAspectModeToRect,
  computePixelCropBox,
  createInitialCropRect,
  getRotatedDimensions,
  moveCropRect,
  resizeCropRect,
  rotateQuarterTurn
} from './image-crop.util';

describe('image-crop.util (géométrie pure recadrage couvertures)', () => {
  it('gère correctement les rotations ±90° et les dimensions pivotées', () => {
    expect(rotateQuarterTurn(0, 90)).toBe(90);
    expect(rotateQuarterTurn(270, 90)).toBe(0);
    expect(rotateQuarterTurn(0, -90)).toBe(270);
    expect(rotateQuarterTurn(90, -90)).toBe(0);

    expect(getRotatedDimensions(1200, 1600, 0)).toEqual({ width: 1200, height: 1600 });
    expect(getRotatedDimensions(1200, 1600, 90)).toEqual({ width: 1600, height: 1200 });
    expect(getRotatedDimensions(1200, 1600, 180)).toEqual({ width: 1200, height: 1600 });
    expect(getRotatedDimensions(1200, 1600, 270)).toEqual({ width: 1600, height: 1200 });
  });

  it('crée un cadre initial centré exact pour Libre, Livre 2:3 et BD 3:4 sur photo paysage ou portrait', () => {
    const free = createInitialCropRect(1600, 1200, 'free');
    expect(free.x).toBeCloseTo(0.04, 5);
    expect(free.width).toBeCloseTo(0.92, 5);

    const bookOnLandscape = createInitialCropRect(1600, 1200, '2:3');
    const pixelRatioLandscape = (bookOnLandscape.width * 1600) / (bookOnLandscape.height * 1200);
    expect(pixelRatioLandscape).toBeCloseTo(2 / 3, 4);
    expect(bookOnLandscape.x).toBeGreaterThanOrEqual(0);
    expect(bookOnLandscape.y).toBeGreaterThanOrEqual(0);
    expect(bookOnLandscape.x + bookOnLandscape.width).toBeLessThanOrEqual(1.0001);
    expect(bookOnLandscape.y + bookOnLandscape.height).toBeLessThanOrEqual(1.0001);

    const bdOnTall = createInitialCropRect(900, 1800, '3:4');
    const pixelRatioTall = (bdOnTall.width * 900) / (bdOnTall.height * 1800);
    expect(pixelRatioTall).toBeCloseTo(3 / 4, 4);
  });

  it('déplace le cadre en le bornant strictement dans [0..1] sans altérer sa taille', () => {
    const start = { x: 0.2, y: 0.2, width: 0.5, height: 0.4 };
    expect(moveCropRect(start, -0.5, -0.5)).toEqual({ x: 0, y: 0, width: 0.5, height: 0.4 });
    expect(moveCropRect(start, 0.9, 0.9)).toEqual({ x: 0.5, y: 0.6, width: 0.5, height: 0.4 });
  });

  it('redimensionne librement et maintient strictement le ratio verrouillé aux coins et bords', () => {
    const start = { x: 0.2, y: 0.2, width: 0.5, height: 0.5 };

    // Libre : coin nord-ouest vers l'extérieur (borné à 0)
    const freeNw = resizeCropRect({
      start,
      handle: 'nw',
      dxNorm: -0.4,
      dyNorm: -0.1,
      imageWidth: 1000,
      imageHeight: 1500,
      aspectRatio: null
    });
    expect(freeNw.x).toBeCloseTo(0, 5);
    expect(freeNw.y).toBeCloseTo(0.1, 5);
    expect(freeNw.x + freeNw.width).toBeCloseTo(0.7, 5);
    expect(freeNw.y + freeNw.height).toBeCloseTo(0.7, 5);

    // Verrouillé 2:3 sur image 1200x1200 : dépassement volontaire -> reste dans [0..1] avec ratio exact 2:3
    const lockedStart = applyAspectModeToRect(start, 1200, 1200, '2:3');
    const lockedSe = resizeCropRect({
      start: lockedStart,
      handle: 'se',
      dxNorm: 0.8,
      dyNorm: 0.8,
      imageWidth: 1200,
      imageHeight: 1200,
      aspectRatio: 2 / 3
    });
    expect(lockedSe.x + lockedSe.width).toBeLessThanOrEqual(1.0001);
    expect(lockedSe.y + lockedSe.height).toBeLessThanOrEqual(1.0001);
    expect((lockedSe.width * 1200) / (lockedSe.height * 1200)).toBeCloseTo(2 / 3, 4);

    // Bord droit en mode verrouillé 3:4
    const lockedE = resizeCropRect({
      start: applyAspectModeToRect(start, 1000, 1000, '3:4'),
      handle: 'e',
      dxNorm: 0.2,
      dyNorm: 0,
      imageWidth: 1000,
      imageHeight: 1000,
      aspectRatio: 3 / 4
    });
    expect((lockedE.width * 1000) / (lockedE.height * 1000)).toBeCloseTo(3 / 4, 4);
  });

  it('calcule des coordonnées pixels valides et borne la résolution de sortie à 1200 px', () => {
    const box = computePixelCropBox({ x: 0.1, y: 0.2, width: 0.5, height: 0.6 }, 3000, 4000);
    expect(box.sx).toBe(300);
    expect(box.sy).toBe(800);
    expect(box.sw).toBe(1500);
    expect(box.sh).toBe(2400);
    expect(box.outHeight).toBe(1200);
    expect(box.outWidth).toBe(750);
  });
});
