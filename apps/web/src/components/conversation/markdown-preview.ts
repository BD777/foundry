import { fromMarkdown } from "mdast-util-from-markdown";
import { splitAnnotationDirectives } from "./remark-codex-annotations";

interface MarkdownNode {
  type: string;
  children?: MarkdownNode[];
  value?: string;
  alt?: string | null;
  lang?: string | null;
}

type Preview = { kind: "text"; text: string } | { kind: "code" | "diagram" };

function inlineText(node: MarkdownNode): string {
  if (node.type === "break") return "\n";
  if (node.type === "html") return "";
  return (
    node.value ?? node.alt ?? node.children?.map(inlineText).join("") ?? ""
  );
}

function* previewParts(node: MarkdownNode): Generator<Preview> {
  if (node.type === "code") {
    yield { kind: node.lang?.toLowerCase() === "mermaid" ? "diagram" : "code" };
  } else if (node.type === "paragraph" || node.type === "heading") {
    // The server bounds excerpts, which may cut through an annotation.
    const plain = splitAnnotationDirectives(inlineText(node))
      .map((segment) => (segment.kind === "text" ? segment.value : ""))
      .join("")
      .replace(/:codex-annotation\{[^}\n]*$/u, "");
    const firstLine = plain.split("\n").find((line) => line.trim());
    if (firstLine)
      yield { kind: "text", text: firstLine.trim().replace(/\s+/gu, " ") };
  } else {
    for (const child of node.children ?? []) yield* previewParts(child);
  }
}

/** First readable line of an answer excerpt, with a fallback for fenced blocks. */
export function markdownPreview(markdown: string): Preview | undefined {
  let fallback: Preview | undefined;
  for (const part of previewParts(fromMarkdown(markdown))) {
    if (part.kind === "text") return part;
    fallback ??= part;
  }
  return fallback;
}
