// Screenshots (plain and labelled) and PDF.
import path from "node:path";
import { ensureMediaDir, getImageMetadata, saveMediaBuffer } from "openclaw/plugin-sdk/media-runtime";
import {
  buildOverlayClearScript,
  buildOverlayInjectionScript,
  planAnnotations,
  scaleAnnotations,
  type RawAnnotationInput,
} from "../bundled/browser/screenshot-annotate.js";
import {
  DEFAULT_BROWSER_SCREENSHOT_MAX_BYTES,
  normalizeBrowserScreenshot,
  readScreenshotViewport,
  SCREENSHOT_VIEWPORT_EXPRESSION,
  type ScreenshotCapture,
} from "../bundled/browser/screenshot.js";
import type { BrowserKind } from "./config.js";
import type { Tab } from "./tab.js";

export type ScreenshotOptions = {
  fullPage?: boolean;
  ref?: string;
  element?: string;
  labels?: boolean;
  type: "png" | "jpeg";
  timeoutMs: number;
};

async function saveMedia(buffer: Buffer, contentType: string, maxBytes: number): Promise<string> {
  await ensureMediaDir();
  return path.resolve((await saveMediaBuffer(buffer, contentType, "browser", maxBytes)).path);
}

export async function saveScreenshot(capture: ScreenshotCapture, type: "png" | "jpeg") {
  const normalized = await normalizeBrowserScreenshot(capture.buffer);
  let { annotations } = capture;
  const before = normalized.sourceDimensions;
  if (annotations?.length && normalized.buffer !== capture.buffer && before) {
    const after = await getImageMetadata(normalized.buffer);
    if (after) {
      annotations = scaleAnnotations(
        annotations,
        after.width / before.width,
        after.height / before.height,
      );
    }
  }
  return {
    imagePath: await saveMedia(
      normalized.buffer,
      normalized.contentType ?? `image/${type}`,
      DEFAULT_BROWSER_SCREENSHOT_MAX_BYTES,
    ),
    imageType: normalized.contentType ? "jpeg" : type,
    ...(capture.viewport ? { viewport: capture.viewport } : {}),
    ...(capture.labels === undefined
      ? {}
      : { labels: true, labelsCount: capture.labels, labelsSkipped: capture.skipped ?? 0 }),
    ...(annotations?.length ? { annotations } : {}),
  };
}

export async function captureScreenshot(
  tab: Tab,
  options: ScreenshotOptions,
): Promise<ScreenshotCapture> {
  const { page } = tab;
  const { type, timeoutMs: timeout } = options;
  const target =
    options.ref || options.element
      ? tab.locate({ ref: options.ref, selector: options.element }).first()
      : undefined;
  const shoot = () =>
    target
      ? target.screenshot({ type, timeout })
      : page.screenshot({ type, timeout, fullPage: options.fullPage });

  if (!options.labels) {
    const viewport =
      target || options.fullPage
        ? undefined
        : readScreenshotViewport(await page.evaluate(SCREENSHOT_VIEWPORT_EXPRESSION));
    return { buffer: await shoot(), ...(viewport ? { viewport } : {}) };
  }

  await target?.scrollIntoViewIfNeeded({ timeout });
  const view = await page.evaluate(() => ({
    x: window.scrollX,
    y: window.scrollY,
    width: window.innerWidth,
    height: window.innerHeight,
  }));
  const toDocument = (box: { x: number; y: number; width: number; height: number }) => ({
    ...box,
    x: box.x + view.x,
    y: box.y + view.y,
  });
  const boxes = await Promise.all(
    [...tab.refs].map(async ([ref, { role, name }]): Promise<RawAnnotationInput[]> => {
      const box = await tab
        .locate({ ref })
        .boundingBox({ timeout })
        .catch(() => null);
      return box ? [{ ref, role, ...(name ? { name } : {}), doc: toDocument(box) }] : [];
    }),
  );
  const elementBox = await target?.boundingBox();
  if (target && !elementBox) {
    throw new Error("Cannot take a screenshot of an element that is not visible or has no size");
  }
  const plan = planAnnotations({
    inputs: boxes.flat(),
    space: target ? "element" : options.fullPage ? "fullpage" : "viewport",
    scroll: { x: view.x, y: view.y },
    viewport: { width: view.width, height: view.height },
    ...(elementBox ? { elementRect: toDocument(elementBox) } : {}),
  });
  try {
    await page.evaluate(
      buildOverlayInjectionScript({
        items: plan.overlayItems,
        captureY: target ? view.y + elementBox!.y : options.fullPage ? 0 : view.y,
      }),
    );
    return {
      buffer: await shoot(),
      labels: plan.overlayItems.length,
      skipped: plan.skipped,
      annotations: plan.annotations,
    };
  } finally {
    await page.evaluate(buildOverlayClearScript()).catch(() => {});
  }
}

// --- PDF ---

/** A minimal PDF with one JPEG per page (from the original mod). */
function jpegPdf(pages: { jpeg: Buffer; width: number; height: number }[]): Buffer {
  const objects: (string | Buffer)[] = ["", ""]; // 1: catalog, 2: page tree, filled in below
  const add = (object: string | Buffer) => objects.push(object);
  const kids = pages.map(({ jpeg, width, height }) => {
    const image = add(
      Buffer.concat([
        Buffer.from(
          `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
        ),
        jpeg,
        Buffer.from("\nendstream"),
      ]),
    );
    const [w, h] = [(width * 0.75).toFixed(2), (height * 0.75).toFixed(2)];
    const draw = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    const content = add(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    return add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${image} 0 R >> >> /Contents ${content} 0 R >>`,
    );
  });
  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${kids.map((id) => `${id} 0 R`).join(" ")}] /Count ${kids.length} >>`;
  const parts = [Buffer.from("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n", "latin1")];
  const offsets: number[] = [];
  let length = parts[0]!.length;
  for (const [index, object] of objects.entries()) {
    offsets.push(length);
    const part = Buffer.concat([
      Buffer.from(`${index + 1} 0 obj\n`),
      Buffer.from(object as string),
      Buffer.from("\nendobj\n"),
    ]);
    parts.push(part);
    length += part.length;
  }
  const xref = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}

const PDF_PAGE_HEIGHT = 1_400;
const PDF_MAX_PAGES = 60;

/** Stock Firefox prints a real PDF. Camoufox's protocol cannot print, so its PDF is made of page images. */
export async function savePdf(
  tab: Tab,
  kind: BrowserKind,
): Promise<{ path: string; note?: string }> {
  const { page } = tab;
  let buffer: Buffer;
  let note: string | undefined;
  if (kind === "firefox") {
    buffer = await page.pdf({ printBackground: true });
  } else {
    const size = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      height: document.documentElement.scrollHeight,
    }));
    const pages = [];
    for (let y = 0; y < size.height && pages.length < PDF_MAX_PAGES; y += PDF_PAGE_HEIGHT) {
      const clip = {
        x: 0,
        y,
        width: size.width,
        height: Math.min(PDF_PAGE_HEIGHT, size.height - y),
      };
      const jpeg = await page.screenshot({ type: "jpeg", quality: 85, fullPage: true, clip });
      const pixels = await getImageMetadata(jpeg);
      pages.push({
        jpeg,
        width: pixels?.width ?? Math.round(clip.width),
        height: pixels?.height ?? Math.round(clip.height),
      });
    }
    buffer = jpegPdf(pages);
    note = `Camoufox cannot print, so this PDF holds page images; its text is not selectable.${size.height > PDF_PAGE_HEIGHT * PDF_MAX_PAGES ? ` Only the first ${PDF_MAX_PAGES} pages are included.` : ""}`;
  }
  return {
    path: await saveMedia(buffer, "application/pdf", buffer.byteLength),
    ...(note ? { note } : {}),
  };
}
