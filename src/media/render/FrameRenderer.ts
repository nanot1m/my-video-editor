export interface FrameRenderer {
  resize(width: number, height: number): void;
  draw(frame: VideoFrame): void;
  clear(): void;
}

/** Letterboxed Canvas 2D renderer. A WebGL/WebGPU implementation only needs to satisfy FrameRenderer. */
export class Canvas2DRenderer implements FrameRenderer {
  private ctx: OffscreenCanvasRenderingContext2D;

  constructor(private readonly canvas: OffscreenCanvas) {
    const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
    if (!ctx) throw new Error('2D context unavailable');
    this.ctx = ctx;
  }

  resize(width: number, height: number): void {
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
  }

  draw(frame: VideoFrame): void {
    const cw = this.canvas.width;
    const ch = this.canvas.height;
    if (cw === 0 || ch === 0) return;
    const fw = frame.displayWidth;
    const fh = frame.displayHeight;
    const scale = Math.min(cw / fw, ch / fh);
    const dw = Math.round(fw * scale);
    const dh = Math.round(fh * scale);
    const dx = (cw - dw) >> 1;
    const dy = (ch - dh) >> 1;
    this.ctx.fillStyle = '#000';
    if (dx > 0) {
      this.ctx.fillRect(0, 0, dx, ch);
      this.ctx.fillRect(dx + dw, 0, cw - dx - dw, ch);
    }
    if (dy > 0) {
      this.ctx.fillRect(0, 0, cw, dy);
      this.ctx.fillRect(0, dy + dh, cw, ch - dy - dh);
    }
    this.ctx.drawImage(frame, dx, dy, dw, dh);
  }

  clear(): void {
    this.ctx.fillStyle = '#000';
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }
}
