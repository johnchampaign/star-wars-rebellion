// Page-screenshot helper for the bug-report flow. Wraps html2canvas in a
// lazy-import so the ~250KB rasterizer isn't bundled into the main chunk —
// only fetched when the player clicks "Report a problem".
//
// The report dialog is already open when this runs; it carries
// data-html2canvas-ignore so the screenshot shows what the player was looking
// at, not the dialog itself.
// Returns base64 PNG without the data-URL prefix.
/** Whether it's safe to auto-capture a page screenshot for the bug report.
 *  html2canvas does heavy SYNCHRONOUS main-thread work (it clones the DOM and
 *  rasterizes every image on the board). On phones/tablets that routinely
 *  freezes the page for many seconds or OOM-crashes the tab — a player on
 *  mobile Chrome reported the whole site locking up the moment they pressed
 *  "Report a problem". The screenshot is only a nice-to-have (the report's text
 *  + game-state snapshot are what matter), so we skip it on touch / small-
 *  viewport devices and keep it on desktop, where it's reliable. */
export function screenshotAutoCaptureSafe(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const narrow = (window.innerWidth || 0) < 820;
    return !coarse && !narrow;
  } catch {
    return false;
  }
}

/** html2canvas draws an inline <svg> by turning it into a standalone image,
 *  and a standalone SVG image may not load anything external. So every unit
 *  and leader picture on the map came out missing, and the report preview
 *  looked like the whole board's art had broken (#907). Swap each SVG
 *  <image> in the CLONE for a data: URL (from the browser cache, so cheap);
 *  the live page is untouched. */
async function inlineSvgImages(doc: Document): Promise<void> {
  const cache = new Map<string, Promise<string | null>>();
  const toDataUrl = (url: string) => {
    let p = cache.get(url);
    if (!p) {
      p = fetch(url).then((r) => (r.ok ? r.blob() : null)).then((b) => b && new Promise<string | null>((res) => {
        const fr = new FileReader();
        fr.onload = () => res(typeof fr.result === 'string' ? fr.result : null);
        fr.onerror = () => res(null);
        fr.readAsDataURL(b);
      })).catch(() => null);
      cache.set(url, p);
    }
    return p;
  };
  const images = Array.from(doc.querySelectorAll('svg image'));
  await Promise.race([
    Promise.all(images.map(async (img) => {
      const attr = img.hasAttribute('href') ? 'href' : 'xlink:href';
      const url = img.getAttribute(attr);
      if (!url || url.startsWith('data:')) return;
      const data = await toDataUrl(new URL(url, doc.baseURI || location.href).href);
      if (data) img.setAttribute(attr, data);
    })),
    new Promise((r) => setTimeout(r, 3000)), // never hold the report up
  ]);
}

/** html2canvas doesn't know a closed <details> hides its contents: it cloned
 *  them all (slow, #917) and drew them over whatever sits below. */
function insideClosedDetails(el: Element): boolean {
  const parent = el.parentElement;
  return parent instanceof HTMLDetailsElement && !parent.open && el.tagName !== 'SUMMARY';
}

export async function capturePageScreenshot(): Promise<string | null> {
  try {
    const { default: html2canvas } = await import('html2canvas');
    const canvas = await html2canvas(document.body, {
      width: window.innerWidth,
      height: window.innerHeight,
      x: window.scrollX,
      y: window.scrollY,
      // Cap output resolution to avoid huge files on hi-DPR displays.
      scale: Math.min(window.devicePixelRatio || 1, 1.5),
      useCORS: true,
      logging: false,
      backgroundColor: '#15171c',
      onclone: inlineSvgImages,
      ignoreElements: insideClosedDetails,
    });
    const dataUrl = canvas.toDataURL('image/png');
    const comma = dataUrl.indexOf(',');
    return comma >= 0 ? dataUrl.slice(comma + 1) : null;
  } catch (err) {
    console.warn('[screenshot] capture failed:', err);
    return null;
  }
}
