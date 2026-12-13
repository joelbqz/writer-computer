import { EditorView, ViewPlugin, drawSelection } from "@codemirror/view";
import { Compartment, type Extension, Prec } from "@codemirror/state";
import { html } from "@codemirror/lang-html";
import { markdown } from "@codemirror/lang-markdown";
import { history } from "@codemirror/commands";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { tags } from "@lezer/highlight";
import { GFM } from "@lezer/markdown";
import { codeBlockWrapFacet } from "@/lib/prosemark-core/codeFenceScroll";
import {
  prosemarkBasicSetup,
  prosemarkBaseThemeSetup,
  prosemarkMarkdownSyntaxExtensions,
} from "@/lib/prosemark-core/main";
import * as editorApi from "@/hooks/editor-api";
import { useSettingsStore } from "@/stores/settings-store";
import { dragFreezeExtensions } from "./drag-selection-gate";
import { editorBodyContextMenuExtension } from "./editor-body-menu";
import { editorClipboardExtension } from "./editor-clipboard";
import { editorSearchExtensions } from "./editor-search-extensions";
import { useEditorSearchStore } from "./editor-search-store";
import { headingDecorations } from "./heading-decorations";
import { htmlBlockDecorations, htmlBlockParserExtension } from "./html-block-decorations";
import { imageSrcResolver } from "./image-src-resolver";
import { linkNavigationExtension } from "./link-navigation";
import { markdownFormatting } from "./markdown-formatting";
import { mathDecorations } from "./math-decorations";
import { mermaidDecorations } from "./mermaid-decorations";
import { readOnlyModeExtensions } from "./read-only-mode";
import { tableDecorations } from "./table-decorations";
import { viewportParsePlugin } from "./viewport-parse";
import { wikiLinkExtension } from "./wiki-link-extension";

// Focus the editor when its pane is revealed (tab switch). Panes hide via an
// `invisible` class, so watch for that flipping off.
function focusOnRevealExtension(isDisposed: () => boolean): Extension {
  return ViewPlugin.define((view) => {
    const pane = view.dom.closest<HTMLElement>("[data-pane]");
    if (!pane) return { destroy() {} };

    let wasHidden = pane.classList.contains("invisible");

    const mo = new MutationObserver(() => {
      if (isDisposed()) return;
      const isHidden = pane.classList.contains("invisible");
      if (wasHidden && !isHidden) {
        view.focus();
      }
      wasHidden = isHidden;
    });

    mo.observe(pane, { attributes: true, attributeFilter: ["class"] });

    return { destroy: () => mo.disconnect() };
  });
}

const WRAP_CODE_BLOCKS_KEY = "editor.wrap-code-blocks";

const readWrapCodeBlocks = () =>
  useSettingsStore.getState().settings[WRAP_CODE_BLOCKS_KEY] === true;

// Feed the `editor.wrap-code-blocks` setting into `codeBlockWrapFacet`. The
// starting value is read when the state is created (settings hydrate before
// the editor mounts); later changes reconfigure the compartment, so an open
// note rewraps the moment the setting flips.
function codeBlockWrapSettingExtension(): Extension {
  const compartment = new Compartment();
  return [
    compartment.of(codeBlockWrapFacet.of(readWrapCodeBlocks())),
    ViewPlugin.define((view) => {
      const unsubscribe = useSettingsStore.subscribe(() => {
        const wrap = readWrapCodeBlocks();
        if (wrap === view.state.facet(codeBlockWrapFacet)) return;
        view.dispatch({ effects: compartment.reconfigure(codeBlockWrapFacet.of(wrap)) });
      });
      return { destroy: unsubscribe };
    }),
  ];
}

const headingWeightHighlight = Prec.highest(
  syntaxHighlighting(
    HighlightStyle.define([
      { tag: tags.strong, fontWeight: "600" },
      { tag: tags.heading, fontWeight: "600" },
      { tag: tags.heading1, fontWeight: "600" },
      { tag: tags.heading2, fontWeight: "600" },
      { tag: tags.heading3, fontWeight: "600" },
      { tag: tags.heading4, fontWeight: "600" },
      { tag: tags.heading5, fontWeight: "600" },
      { tag: tags.heading6, fontWeight: "600" },
    ]),
  ),
);

// Mirror document and caret changes into the editor store. Swaps and reloads
// carry a "writer" userEvent and are skipped: the store already has that
// content and the caret is being restored, not moved.
function storeSyncExtension(getFilePath: () => string): Extension {
  return EditorView.updateListener.of((update) => {
    const isSwap = update.transactions.some((tr) => tr.isUserEvent("writer"));
    if (update.docChanged && !isSwap) {
      editorApi.updateContent(getFilePath(), update.state.doc.toString());
    }
    if (update.selectionSet && !isSwap) {
      editorApi.updateCursorPos(getFilePath(), update.state.selection.main.head);
    }
    if (update.docChanged || update.selectionSet) {
      useEditorSearchStore.getState().bumpDocVersion(update.view);
    }
  });
}

// The HTML dialect lang-markdown parses inline and block HTML with. Its
// default auto-closes a tag as soon as its `>` is typed; in prose that puts
// `</details>` after the caret, and a writer who types their own closing tag
// ends up with two.
const htmlTagLanguage = html({ matchClosingTags: false, autoCloseTags: false });

export function createEditorExtensions(
  getFilePath: () => string,
  isDisposed: () => boolean,
  historyCompartment: Compartment,
  readOnlyCompartment: Compartment,
  readOnly: boolean,
): Extension[] {
  return [
    // Reading mode lives in its own compartment so the setting can toggle it
    // on a live view. See `read-only-mode.ts`.
    readOnlyCompartment.of(readOnlyModeExtensions(readOnly)),
    markdown({
      codeLanguages: languages,
      extensions: [GFM, prosemarkMarkdownSyntaxExtensions, htmlBlockParserExtension],
      htmlTagLanguage,
    }),
    linkNavigationExtension(getFilePath, isDisposed),
    editorBodyContextMenuExtension(getFilePath, isDisposed),
    // Undo history lives in its own compartment so a tab swap can reset it
    // (reconfigure out and back in) without tearing down the rest of the setup.
    historyCompartment.of(history()),
    prosemarkBasicSetup(),
    codeBlockWrapSettingExtension(),
    editorSearchExtensions,
    // Freeze unfurl/fold decisions while a pointer drag is in flight, so the
    // text doesn't reflow under the cursor as the live selection sweeps
    // across markdown nodes. Drives prosemark's `unfurlFreezeFacet` from a
    // pointerdown selection snapshot; the unfreeze on pointerup re-asserts
    // selection so a single rebuild runs against the final live ranges.
    dragFreezeExtensions,
    drawSelection(),
    prosemarkBaseThemeSetup(),
    headingWeightHighlight,
    viewportParsePlugin,
    tableDecorations(),
    htmlBlockDecorations(),
    mermaidDecorations(),
    mathDecorations(),
    headingDecorations,
    imageSrcResolver(getFilePath),
    wikiLinkExtension(getFilePath, isDisposed),
    markdownFormatting,
    storeSyncExtension(getFilePath),
    editorClipboardExtension(getFilePath, isDisposed),
    focusOnRevealExtension(isDisposed),
  ];
}
