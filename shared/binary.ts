/** Blob constructors snapshot their bytes. Once a local archive owns no views,
 * shrink transferable buffers instead of retaining large unreachable backing
 * stores until the browser's next GC. Older browsers still use bounded volumes. */
export function releaseBinaryBuffer(buffer:ArrayBuffer) {
  const owned=buffer as ArrayBuffer & {transfer?:(size:number)=>ArrayBuffer;detached?:boolean};
  if(typeof owned.transfer==="function" && !owned.detached)owned.transfer(0);
}

export function utf8ByteLength(value:string) {
  const bytes=new TextEncoder().encode(value),length=bytes.byteLength;
  releaseBinaryBuffer(bytes.buffer);return length;
}
