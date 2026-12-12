import type { ContentNode } from "./dto";

const blocks = new Set(["paragraph", "heading", "blockquote", "codeBlock", "listItem", "taskItem", "tableCell", "tableHeader"]);
const nodeText = (node: ContentNode): string => node.type === "text" ? node.text ?? "" : (node.content ?? []).map(nodeText).join("");

// Display-only summary for a local note in the browser that holds its body.
// It reads past the title projection, so it must never be uploaded, written to
// the search table or reused as a title.
export function localSummary(content: ContentNode): string {
  const top = content.content ?? [];
  const body = top[0] && ["paragraph", "heading"].includes(top[0].type ?? "") ? top.slice(1) : top;
  for (const node of body) {
    const units: string[] = [];
    const walk = (current: ContentNode) => {
      if (blocks.has(current.type ?? "")) units.push(nodeText(current).trim());
      else for (const child of current.content ?? []) walk(child);
    };
    walk(node);
    const unit = units.find(Boolean);
    if (unit) return unit.slice(0, 500);
  }
  return "";
}
