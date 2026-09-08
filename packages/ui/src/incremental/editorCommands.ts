import { EditorSelection } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

export function toggleLinePrefix(view: EditorView, prefix: string): void {
  const changes = view.state.changeByRange((range) => {
    const line = view.state.doc.lineAt(range.from);
    const remove = line.text.startsWith(prefix);
    return {
      changes: remove
        ? { from: line.from, to: line.from + prefix.length, insert: "" }
        : { from: line.from, insert: prefix },
      range,
    };
  });
  view.dispatch(changes);
  view.focus();
}

export function toggleHeading(view: EditorView, level: number): void {
  const line = view.state.doc.lineAt(view.state.selection.main.from);
  const current = /^(#{1,7})\s+/.exec(line.text);
  const prefix = `${"#".repeat(level)} `;
  view.dispatch({
    changes: current
      ? { from: line.from, to: line.from + current[0].length, insert: current[1]!.length === level ? "" : prefix }
      : { from: line.from, insert: prefix },
  });
  view.focus();
}

export function wrapSelection(view: EditorView, before: string, after = before): void {
  const transaction = view.state.changeByRange((range) => {
    const selected = view.state.sliceDoc(range.from, range.to);
    return {
      changes: { from: range.from, to: range.to, insert: `${before}${selected}${after}` },
      range: EditorSelection.range(range.from + before.length, range.to + before.length),
    };
  });
  view.dispatch(transaction);
  view.focus();
}

export function insertTable(view: EditorView): void {
  const table = "| 列 1 | 列 2 | 列 3 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |\n";
  const position = view.state.selection.main.from;
  view.dispatch({ changes: { from: position, insert: table }, selection: { anchor: position + 2 } });
  view.focus();
}
