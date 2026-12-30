export type Size = { width: number; height: number };
/** Dimensions are CSS pixels at 100%. */
export type Sheet = Size & {
  /** Largest scale a sheet opens at when it does not open whole. */
  readable: number;
};
export type Zoom = "auto" | "sheet" | "width" | number;

const FIT_INSET = 32;
const MAX_SCALE = 8;
// Taller than a whole sheet gets on a phone held sideways, even when expanded.
const SHORT_SHEET = 300;

export function resolveZoom(zoom: Zoom, sheet: Sheet, area: Size) {
  const width = Math.max(area.width - FIT_INSET, 1) / sheet.width;
  const min = Math.min(
    width,
    Math.max(area.height - FIT_INSET, 1) / sheet.height,
  );
  const max = Math.max(MAX_SCALE, width);

  let mode = zoom;
  if (mode === "auto") {
    // A whole portrait sheet is too small to read in a wide viewer. So is a
    // landscape one on a short screen, if the width allows at least twice as much.
    const small =
      sheet.height > sheet.width ||
      (sheet.height * min < SHORT_SHEET && width >= min * 2);
    if (!small || min >= Math.min(width, sheet.readable)) mode = "sheet";
    else mode = width <= sheet.readable ? "width" : sheet.readable;
  }
  const scale =
    mode === "sheet"
      ? min
      : mode === "width"
        ? width
        : Math.min(Math.max(mode, min), max);
  return { mode, scale, min, max };
}
