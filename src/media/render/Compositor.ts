import type { CanvasSettings, Transform } from '../../timeline/model';

export interface Layer {
  frame: VideoFrame;
  transform: Transform;
}

/**
 * Draws layers (bottom first) into a 2D context, mapping project pixels to the target canvas.
 * Used for the preview (letterboxed into the display canvas) and for export (1:1 into a project-size canvas).
 */
export function composite(
  ctx: OffscreenCanvasRenderingContext2D,
  targetW: number,
  targetH: number,
  canvas: CanvasSettings,
  layers: Layer[],
): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, targetW, targetH);
  const scale = Math.min(targetW / canvas.width, targetH / canvas.height);
  const dw = canvas.width * scale;
  const dh = canvas.height * scale;
  const ox = (targetW - dw) / 2;
  const oy = (targetH - dh) / 2;
  ctx.fillStyle = '#111';
  ctx.fillRect(ox, oy, dw, dh);
  ctx.save();
  ctx.beginPath();
  ctx.rect(ox, oy, dw, dh);
  ctx.clip();
  for (const l of layers) {
    const t = l.transform;
    ctx.globalAlpha = Math.max(0, Math.min(1, t.opacity));
    ctx.drawImage(l.frame, ox + t.x * scale, oy + t.y * scale, t.width * scale, t.height * scale);
  }
  ctx.restore();
  ctx.globalAlpha = 1;
}
