import { expect, it } from "vitest";
import { localSummary } from "../../shared/localSummary";
import type { ContentNode } from "../../shared/dto";

const text = (value: string): ContentNode => ({ type: "text", text: value });
const paragraph = (value = ""): ContentNode => ({ type: "paragraph", content: value ? [text(value)] : [] });
const doc = (...content: ContentNode[]): ContentNode => ({ type: "doc", content });

it("summarizes the first body block after the title projection", () => {
  expect(localSummary(doc(paragraph("Title"), paragraph("First body line"), paragraph("Second body line")))).toBe("First body line");
  expect(localSummary(doc(paragraph(), paragraph("Untitled body")))).toBe("Untitled body");
  expect(localSummary(doc({ type: "heading", attrs: { level: 1 }, content: [text("Heading")] }, paragraph("Under the heading")))).toBe("Under the heading");
  expect(localSummary(doc(paragraph("Title"), paragraph("   "), paragraph("After blank")))).toBe("After blank");
});
it("never falls back to the title or to attachment names", () => {
  expect(localSummary(doc(paragraph("Only a title")))).toBe("");
  expect(localSummary(doc(paragraph("Title"), { type: "paragraph", content: [{ type: "inlineFile", attrs: { fileName: "secret.txt" } }] }))).toBe("");
});
it("reads nested list items and table cells as blocks", () => {
  const list: ContentNode = { type: "bulletList", content: [{ type: "listItem", content: [paragraph("First item")] }, { type: "listItem", content: [paragraph("Second item")] }] };
  expect(localSummary(doc(paragraph("Title"), list))).toBe("First item");
  const table: ContentNode = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [paragraph("Cell one")] }] }] };
  expect(localSummary(doc(paragraph("Title"), table))).toBe("Cell one");
  expect(localSummary(doc(table))).toBe("Cell one");
});
it("caps the summary at 500 characters", () => {
  expect(localSummary(doc(paragraph("Title"), paragraph("x".repeat(600))))).toHaveLength(500);
});
