import { z } from "zod";
import type { ContentNode } from "./dto";
export const storageSchema = z.enum(["remote", "local"]);
export type NoteStorage = z.infer<typeof storageSchema>;
export const LOCAL_PROTOCOL_HEADER = "X-Uranus-Local-Protocol";
export const LOCAL_PROTOCOL_VERSION = "1";
export function normalizeLocalTitle(value: string): string {
  return Array.from(value.normalize("NFC").replace(/[\r\n\u2028\u2029]+/g, " ").trim()).slice(0, 256).join("");
}
// Only the first top-level paragraph/heading is a title projection. Never
// inspect following blocks, attachment names or table/list descendants.
export function projectLocalTitle(content: ContentNode): { title: string; content: ContentNode } {
  const first = content.content?.[0];
  if (!first || !["paragraph", "heading"].includes(first.type ?? "") || !(first.content ?? []).every(node => node.type === "text" || node.type === "hardBreak")) {
    return { title: "", content: { ...content, content: [{ type: "paragraph" }, ...(content.content ?? [])] } };
  }
  const text = (first.content ?? []).map(node => node.type === "text" ? node.text ?? "" : node.type === "hardBreak" ? "\n" : "").join("");
  return { title: normalizeLocalTitle(text), content };
}
const title = z.string().refine(value => Array.from(value).length <= 256, "TITLE_TOO_LONG").transform(normalizeLocalTitle);
export const localCreateSchema = z.object({ operation_id: z.string().uuid(), folder_id: z.number().int().positive(), title }).strict();
export const localPatchSchema = z.object({
  operation_id: z.string().uuid(), expected_revision: z.number().int().positive(),
  title: title.optional(), folder_id: z.number().int().positive().optional(), pinned: z.boolean().optional(), starred: z.boolean().optional(), touch: z.literal(true).optional(),
}).strict().refine(value => value.title !== undefined || value.folder_id !== undefined || value.pinned !== undefined || value.starred !== undefined || value.touch === true);
