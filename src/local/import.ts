import { parseMarkdownPaste } from "../components/editor/markdownPaste";
import { markdownToContent } from "../../shared/markdown";
import { projectLocalTitle } from "../../shared/localNotes";
import { createLocalNoteMetadata, uuidv7 } from "../api/client";
import { localDatabase } from "./runtime";
import type { ContentNode } from "../../shared/dto";
export async function localImportMarkdown(folderId:number,text:string,chooseTitle:(title:string)=>string | null) {
  const db=localDatabase.scoped();
  if(new TextEncoder().encode(text).length>1500000)throw new Error("IMPORT_TOO_LARGE");
  const parsed=parseMarkdownPaste(text,true),attachments=(parsed?.pending ?? []).map(item=>({id:"local-"+crypto.randomUUID(),file:item.file}));
  const rewrite=(node:ContentNode):ContentNode=>{
    if(typeof node.attrs?.pending==="number") {const item=attachments[node.attrs.pending];if(!item)throw new Error("LOCAL_ATTACHMENT_MISSING");return {type:"inlineImage",attrs:{attachmentId:item.id,src:`/api/attachments/${item.id}`,alt:String(node.attrs.alt ?? "")}};}
    return {...node,...(node.content?{content:node.content.map(rewrite)}:{})};
  };
  let content=parsed?{type:"doc",content:parsed.blocks.map(rewrite)}:markdownToContent(text);
  const projection=projectLocalTitle(content),title=chooseTitle(projection.title);if(title===null)throw new Error("IMPORT_CANCELLED");
  content={...projection.content,content:[{type:"paragraph",content:title?[{type:"text",text:title}]:[]},...(projection.content.content?.slice(1) ?? [])]};
  const id=uuidv7(),preparation=await db.prepare(id,folderId,content,attachments);
  db.assertActive();const result=await createLocalNoteMetadata(preparation.payload);await db.finishCreation(id,result.id,result.revision);return result;
}
