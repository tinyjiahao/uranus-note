import { expect,it } from "vitest";
import { archiveHash,writeLocalVolumes,readLocalVolume } from "../../shared/localArchive";
async function* entries(count:number,size=1) { for(let i=0;i<count;i++) yield {path:`data/notes/${i}.json`,bytes:new Uint8Array(size).fill(i%255)}; }
it("rolls at the entry limit and checks independent volumes",async()=>{
  let count=0,volumes=0;
  for await (const volume of writeLocalVolumes("archive",entries(2001))) {
    const parsed=await readLocalVolume(volume.blob,{...volume,archiveId:"archive"}); count+=parsed.entries.size; volumes++;
  }
  expect(count).toBe(2001); expect(volumes).toBe(2);
},20000);
it("rejects corruption, unsupported compression and traversal even with a recomputed volume hash",async()=>{
  for await (const volume of writeLocalVolumes("archive",entries(1))) {
    const bytes=new Uint8Array(await volume.blob.arrayBuffer()); bytes[8]=8;
    await expect(readLocalVolume(new Blob([bytes]),{...volume,archiveId:"archive",sha256:await archiveHash(bytes)})).rejects.toThrow("ARCHIVE_ZIP_LOCAL_HEADER");
    await expect(readLocalVolume(new Blob([bytes]),{...volume,archiveId:"archive"})).rejects.toThrow("ARCHIVE_HASH_MISMATCH");
  }
  async function* bad() { yield {path:"data/../secret",bytes:new Uint8Array(1)}; }
  await expect(async()=>{for await(const _ of writeLocalVolumes("archive",bad())) { /* none */ }}).rejects.toThrow("ARCHIVE_ENTRY_INVALID");
});
it("supports a logical note larger than 100MB through bounded volumes",async()=>{
  let bytes=0,volumes=0;
  for await (const volume of writeLocalVolumes("large",entries(11,10000000))) {
    expect(volume.bytes).toBeLessThanOrEqual(50000000);
    const restored=await readLocalVolume(volume.blob,{...volume,archiveId:"large"});
    for(const data of restored.entries.values()) bytes+=data.length; volumes++;
  }
  expect(bytes).toBe(110000000); expect(volumes).toBe(3);
},60000);
