import { useEffect, useState } from "react";
import { localDatabase } from "./runtime";
import { identity, identityMatches, onIdentityChange } from "../state/identity";
export const localAttachmentId=(src:string)=>/^\/api\/attachments\/(local-[a-zA-Z0-9_-]+)$/.exec(src)?.[1];
export async function resourceBlob(src:string) {
  const expected=identity(),id=localAttachmentId(src);
  let blob:Blob;
  if(id)blob=(await localDatabase.attachment(id)).blob;
  else {const response=await fetch(src,{credentials:"same-origin"});if(!response.ok)throw new Error("ATTACHMENT_UNAVAILABLE");blob=await response.blob();}
  if(!identityMatches(expected))throw new Error("LOCAL_IDENTITY_LOCKED");return blob;
}
export function useAttachmentUrl(src:string) {
  const [url,setUrl]=useState(localAttachmentId(src)?undefined:src);
  useEffect(()=>{
    if(!localAttachmentId(src)){setUrl(src);return;}
    let active=true,objectUrl="";setUrl(undefined);
    const clear=()=>{active=false;if(objectUrl)URL.revokeObjectURL(objectUrl);setUrl(undefined);};
    const unsubscribe=onIdentityChange(clear);
    void resourceBlob(src).then(blob=>{if(active){objectUrl=URL.createObjectURL(blob);setUrl(objectUrl);}},()=>{});
    return()=>{active=false;unsubscribe();if(objectUrl)URL.revokeObjectURL(objectUrl);};
  },[src]);return url;
}
export async function downloadLocalAttachment(id:string,name:string) {
  const blob=await resourceBlob(`/api/attachments/${id}`),url=URL.createObjectURL(blob);
  const link=document.createElement("a");link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
