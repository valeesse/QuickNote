export type { HeadingLevel } from "./headingNumberFormat";
import type { HeadingLevel } from "./headingNumberFormat";

export interface HeadingEntry {
  id: string;
  from: number;
  textFrom: number;
  displayTextFrom: number;
  to: number;
  line: number;
  level: HeadingLevel;
  text: string;
  number: string;
  sectionTo: number;
  children: HeadingEntry[];
}

export interface DocumentMetrics {
  characters: number;
  lines: number;
  headings: number;
}

export interface DocumentSnapshot {
  markdown: string;
  metrics: DocumentMetrics;
}
