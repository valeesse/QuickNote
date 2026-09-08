export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type HeadingNumberFormatter = (
  counters: readonly number[],
  level: HeadingLevel,
) => string;

const CHINESE_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

export function formatChineseInteger(value: number): string {
  if (value < 10) return CHINESE_DIGITS[value]!;
  if (value < 20) return `十${value % 10 ? CHINESE_DIGITS[value % 10]! : ""}`;
  if (value < 100) {
    const ones = value % 10;
    return `${CHINESE_DIGITS[Math.floor(value / 10)]!}十${ones ? CHINESE_DIGITS[ones]! : ""}`;
  }
  return String(value);
}

export const defaultHeadingNumberFormatter: HeadingNumberFormatter = (counters, level) => {
  if (level === 1) return `${formatChineseInteger(counters[0] ?? 0)}、`;
  if (level <= 4) return `${counters.slice(0, level).join(".")} `;
  if (level === 5) return `(${counters[4] ?? 0}) `;
  if (level === 6) return `${formatAlphabeticCounter(counters[5] ?? 0)}. `;
  return "• ";
};

function formatAlphabeticCounter(value: number): string {
  let current = Math.max(1, value);
  let result = "";
  while (current > 0) {
    current -= 1;
    result = String.fromCharCode(97 + (current % 26)) + result;
    current = Math.floor(current / 26);
  }
  return result;
}
