import type { HeadingEntry } from "./types";
import { flattenHeadings } from "./headingIndex";

const SOURCE_NUMBER_SIZE_PX = 12;
const PREVIEW_NUMBER_SIZE_BY_LEVEL = [0, 20.16, 16.13, 13.82, 11.52, 11.52, 11.52, 11.52];
const BUTTON_INLINE_PADDING_PX = 9.6;
const NUMBER_TO_TEXT_GAP_PX = 6;
const NUMBER_OUTER_SAFE_INSET_PX = 16;
const widthCache = new Map<string, number>();
let measurementContext: CanvasRenderingContext2D | null | undefined;

/**
 * Returns only the space required by the current document's widest visible
 * heading number. Page padding supplies its own responsive minimum; callers
 * use this value symmetrically on both sides so the text column stays centred.
 */
export function measureHeadingNumberGutter(
  headings: HeadingEntry[],
  excludedHeadingFrom = -1,
): number {
  return measureHeadingNumberGutterFromEntries(flattenHeadings(headings), excludedHeadingFrom);
}

export function measureHeadingNumberGutterFromEntries(
  headings: readonly HeadingEntry[],
  excludedHeadingFrom = -1,
): number {
  let widest = 0;
  for (const heading of headings) {
    if (heading.from === excludedHeadingFrom) continue;
    const previewSize = PREVIEW_NUMBER_SIZE_BY_LEVEL[heading.level] ?? SOURCE_NUMBER_SIZE_PX;
    widest = Math.max(
      widest,
      measureNumber(heading.number, SOURCE_NUMBER_SIZE_PX, 600),
      measureNumber(heading.number, previewSize, 650),
    );
  }
  return widest > 0
    ? Math.ceil(
      widest
      + BUTTON_INLINE_PADDING_PX
      + NUMBER_TO_TEXT_GAP_PX
      + NUMBER_OUTER_SAFE_INSET_PX,
    )
    : 0;
}

function measureNumber(value: string, size: number, weight: number): number {
  const key = `${weight}:${size}:${value}`;
  const cached = widthCache.get(key);
  if (cached !== undefined) return cached;

  const context = getMeasurementContext();
  let width: number;
  if (context) {
    context.font = `${weight} ${size}px "Microsoft YaHei", "微软雅黑", system-ui, sans-serif`;
    width = context.measureText(value).width;
  } else {
    // Deterministic fallback for non-DOM rendering and tests.
    width = Array.from(value).reduce((total, character) => {
      if (character === ".") return total + size * 0.32;
      if (/\d/.test(character)) return total + size * 0.62;
      if (/^[\x00-\x7f]$/.test(character)) return total + size * 0.58;
      return total + size;
    }, 0);
  }
  widthCache.set(key, width);
  return width;
}

function getMeasurementContext() {
  if (measurementContext !== undefined) return measurementContext;
  if (typeof document === "undefined") return (measurementContext = null);
  measurementContext = document.createElement("canvas").getContext("2d");
  return measurementContext;
}
