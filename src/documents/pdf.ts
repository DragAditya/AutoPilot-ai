import { toB64 } from '@/core/crypto';
import { DocumentError } from './model';

/**
 * PDF text extraction with pdfjs-dist.
 *
 * Extension pages load the modern build and point pdfjs at the bundled
 * worker. Node (unit tests) loads the legacy build, which runs the worker
 * in-process. The two imports are dynamic so neither environment has to
 * resolve the other's modules.
 *
 * A PDF with almost no text layer is probably a scan. Instead of returning
 * nothing, the result says so and offers `renderPages`, which rasterises
 * pages so the caller can try a vision model instead.
 */

export interface PageImage {
  mime: 'image/png';
  data: string;
}

export interface PdfText {
  text: string;
  pages: number;
  /** True when the text layer is too thin to be the real content (a scan or a photo of a page). */
  needsVision: boolean;
  /** Rasterise the first pages to PNG. Needs canvas or OffscreenCanvas; rejects where neither exists. */
  renderPages?: (maxPages?: number, scale?: number) => Promise<PageImage[]>;
  /** Release pdfjs resources. Safe to call more than once. */
  dispose: () => Promise<void>;
  warnings: string[];
}

export const MAX_PDF_PAGES = 300;
/** Below this many non-space characters per page on average, treat the PDF as scanned. */
const SCANNED_CHARS_PER_PAGE = 40;

type PdfJs = typeof import('pdfjs-dist');

let loading: Promise<PdfJs> | undefined;

function isNode(): boolean {
  const p = (globalThis as { process?: { versions?: { node?: string } } }).process;
  return !!p?.versions?.node && typeof (globalThis as { window?: unknown }).window === 'undefined';
}

async function loadPdfJs(): Promise<PdfJs> {
  loading ??= (async () => {
    if (isNode()) {
      return (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as PdfJs;
    }
    const lib = await import('pdfjs-dist');
    const worker = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
    lib.GlobalWorkerOptions.workerSrc = worker.default;
    return lib;
  })();
  try {
    return await loading;
  } catch (e) {
    loading = undefined;
    throw e;
  }
}

interface TextItemLike {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
}

function isTextItem(x: unknown): x is TextItemLike {
  return typeof x === 'object' && x !== null && typeof (x as TextItemLike).str === 'string' && Array.isArray((x as TextItemLike).transform);
}

/**
 * Rebuild reading order: group items into lines by baseline, order each line
 * left to right, and leave a blank line where the vertical gap says a new
 * paragraph starts.
 */
export function itemsToText(items: TextItemLike[]): string {
  const usable = items
    .filter((i) => i.str.length > 0)
    .map((i) => ({
      str: i.str,
      x: i.transform[4] ?? 0,
      y: i.transform[5] ?? 0,
      w: i.width || 0,
      h: Math.abs(i.height || i.transform[3] || 10),
    }));
  if (!usable.length) return '';
  usable.sort((a, b) => b.y - a.y || a.x - b.x);

  const lines: { y: number; h: number; parts: typeof usable }[] = [];
  for (const it of usable) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(line.y - it.y) <= Math.max(2, Math.min(line.h, it.h) * 0.5)) {
      line.parts.push(it);
      line.h = Math.max(line.h, it.h);
    } else {
      lines.push({ y: it.y, h: it.h, parts: [it] });
    }
  }

  const out: string[] = [];
  let prev: (typeof lines)[number] | undefined;
  for (const line of lines) {
    line.parts.sort((a, b) => a.x - b.x);
    let text = '';
    let end: number | undefined;
    for (const p of line.parts) {
      if (end !== undefined) {
        const gap = p.x - end;
        if (gap > p.h * 0.15 && !text.endsWith(' ') && !p.str.startsWith(' ')) text += gap > p.h * 2.5 ? '   ' : ' ';
      }
      text += p.str;
      end = p.x + p.w;
    }
    if (prev && prev.y - line.y > Math.max(prev.h, line.h) * 1.9) out.push('');
    out.push(text.replace(/\s+$/, ''));
    prev = line;
  }
  return out.join('\n');
}

function friendlyPdfError(e: unknown): DocumentError {
  const name = (e as { name?: string })?.name ?? '';
  if (name === 'PasswordException') return new DocumentError('This PDF is password-protected. Remove the password and try again.');
  if (name === 'InvalidPDFException') return new DocumentError('This PDF is damaged or is not a real PDF.');
  return new DocumentError('This PDF could not be read. It may be damaged.');
}

type Canvasish = { getContext(type: '2d'): unknown; width: number; height: number };

function makeCanvas(width: number, height: number): { canvas: Canvasish; toPng: () => Promise<string> } {
  const g = globalThis as {
    OffscreenCanvas?: new (w: number, h: number) => Canvasish & { convertToBlob(o: { type: string }): Promise<Blob> };
    document?: { createElement(tag: 'canvas'): Canvasish & { toDataURL(type: string): string } };
  };
  if (g.OffscreenCanvas) {
    const canvas = new g.OffscreenCanvas(width, height);
    return { canvas, toPng: async () => toB64(new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer())) };
  }
  if (g.document?.createElement) {
    const canvas = g.document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return { canvas, toPng: async () => canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '') };
  }
  throw new DocumentError('Scanned pages cannot be turned into images here (no canvas is available).');
}

export async function extractPdfText(bytes: Uint8Array): Promise<PdfText> {
  const pdfjs = await loadPdfJs();
  // pdfjs may transfer (detach) the buffer it is given, so hand it a copy.
  const task = pdfjs.getDocument({
    data: bytes.slice(),
    // pdfjs 6 dropped `isEvalSupported`: it no longer compiles fonts with eval/new Function at all.
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    disableAutoFetch: true,
    disableStream: true,
    disableRange: true,
    useWorkerFetch: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    try {
      await task.destroy();
    } catch {
      /* already gone */
    }
  };

  let doc: Awaited<typeof task.promise>;
  try {
    doc = await task.promise;
  } catch (e) {
    await dispose();
    throw friendlyPdfError(e);
  }

  const warnings: string[] = [];
  const pages = doc.numPages;
  const readPages = Math.min(pages, MAX_PDF_PAGES);
  if (pages > MAX_PDF_PAGES) warnings.push(`Only the first ${MAX_PDF_PAGES} of ${pages} pages were read.`);

  const pageTexts: string[] = [];
  try {
    for (let n = 1; n <= readPages; n++) {
      try {
        const page = await doc.getPage(n);
        const content = await page.getTextContent();
        pageTexts.push(itemsToText((content.items as unknown[]).filter(isTextItem)));
        page.cleanup();
      } catch {
        warnings.push(`Page ${n} could not be read.`);
        pageTexts.push('');
      }
    }
  } catch (e) {
    await dispose();
    throw friendlyPdfError(e);
  }

  const text = pageTexts
    .map((t) => t.trim())
    .filter(Boolean)
    .join('\n\n');
  const visible = text.replace(/\s+/g, '').length;
  const needsVision = visible < SCANNED_CHARS_PER_PAGE * Math.max(1, readPages);

  if (!needsVision) {
    await dispose();
    return { text, pages, needsVision, dispose, warnings };
  }

  const renderPages = async (maxPages = 3, scale = 1.5): Promise<PageImage[]> => {
    if (disposed) throw new DocumentError('This PDF has already been closed.');
    const out: PageImage[] = [];
    for (let n = 1; n <= Math.min(readPages, Math.max(1, maxPages)); n++) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale });
      // Keep the image within what vision models accept comfortably.
      const fit = Math.min(1, 2000 / Math.max(viewport.width, viewport.height));
      const vp = fit < 1 ? page.getViewport({ scale: scale * fit }) : viewport;
      const { canvas, toPng } = makeCanvas(Math.ceil(vp.width), Math.ceil(vp.height));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new DocumentError('Scanned pages cannot be turned into images here (no drawing context).');
      await page.render({ canvas: canvas as unknown as HTMLCanvasElement, canvasContext: ctx as CanvasRenderingContext2D, viewport: vp }).promise;
      out.push({ mime: 'image/png', data: await toPng() });
      page.cleanup();
    }
    return out;
  };

  warnings.push('This PDF has little or no selectable text; it looks like a scan.');
  return { text, pages, needsVision, renderPages, dispose, warnings };
}
