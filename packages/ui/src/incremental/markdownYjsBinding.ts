import { Annotation, type ChangeSpec } from "@codemirror/state";
import type { EditorView, ViewUpdate } from "@codemirror/view";
import * as Y from "yjs";

const remoteYjsChange = Annotation.define<boolean>();
const codeMirrorOrigin = Symbol("quicknote-codemirror-markdown");

export interface MarkdownYjsBinding {
  /** Returns true only when this CodeMirror transaction originated locally. */
  push(update: ViewUpdate): boolean;
  destroy(): void;
}

/** Binds CodeMirror and one canonical Y.Text without serializing either side to
 * HTML. Local and remote origins are explicit, so an update can never echo. */
export function bindMarkdownYText(
  view: EditorView,
  text: Y.Text,
  bootstrapMarkdown: string,
  mayBootstrap: boolean,
  mayMigrateLegacy = false,
): MarkdownYjsBinding {
  if (text.length === 0 && mayBootstrap && bootstrapMarkdown) {
    insertBootstrap(text, bootstrapMarkdown);
  } else if (text.length > 0 && mayMigrateLegacy && text.toString() !== bootstrapMarkdown) {
    text.doc?.transact(() => {
      text.delete(0, text.length);
      if (bootstrapMarkdown) text.insert(0, bootstrapMarkdown);
    }, codeMirrorOrigin);
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: bootstrapMarkdown },
      annotations: remoteYjsChange.of(true),
    });
  } else if (text.length > 0 && text.toString() !== view.state.doc.toString()) {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text.toString() },
      annotations: remoteYjsChange.of(true),
    });
  }

  const observe = (event: Y.YTextEvent, transaction: Y.Transaction) => {
    if (transaction.origin === codeMirrorOrigin) return;
    const changes = deltaToChanges(event.delta);
    if (!changes.length) return;
    view.dispatch({ changes, annotations: remoteYjsChange.of(true) });
  };
  text.observe(observe);

  return {
    push(update) {
      if (!update.docChanged || update.transactions.some((transaction) => transaction.annotation(remoteYjsChange))) return false;
      const changes: Array<{ from: number; to: number; insert: string }> = [];
      update.changes.iterChanges((from, to, _fromB, _toB, inserted) => {
        changes.push({ from, to, insert: inserted.toString() });
      });
      text.doc?.transact(() => {
        for (const change of changes.reverse()) {
          if (change.to > change.from) text.delete(change.from, change.to - change.from);
          if (change.insert) text.insert(change.from, change.insert);
        }
      }, codeMirrorOrigin);
      return true;
    },
    destroy() { text.unobserve(observe); },
  };
}

function insertBootstrap(text: Y.Text, markdown: string) {
  text.doc?.transact(() => text.insert(0, markdown), codeMirrorOrigin);
}

function deltaToChanges(delta: Array<{ insert?: string | object; delete?: number; retain?: number }>): ChangeSpec[] {
  const changes: Array<{ from: number; to: number; insert: string }> = [];
  let position = 0;
  let index = 0;
  while (index < delta.length) {
    const operation = delta[index]!;
    if (operation.retain) {
      position += operation.retain;
      index += 1;
      continue;
    }
    const from = position;
    let deleted = 0;
    let inserted = "";
    while (index < delta.length && !delta[index]!.retain) {
      const edit = delta[index]!;
      deleted += edit.delete ?? 0;
      if (typeof edit.insert === "string") inserted += edit.insert;
      index += 1;
    }
    changes.push({ from, to: from + deleted, insert: inserted });
    position += deleted;
  }
  return changes;
}
