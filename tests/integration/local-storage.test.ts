import { env } from "cloudflare:workers";
import { expect,it } from "vitest";
import { uuidv7 } from "../../src/api/client";
import { createFolder, deleteFolder } from "../../worker/services/folders";
import { createLocalMetadata, patchLocalMetadata } from "../../worker/services/localMetadata";
import { createNote, getNote, patchNote, changeDeletedState, listNotes, createManualVersion } from "../../worker/services/notes";
import { discoverExpiredTrash, queueEmptyTrash, processMaintenance, getJobTargets } from "../../worker/services/maintenance";
async function seed() {
  const folder = await createFolder(env.DB,`local-${uuidv7()}`,undefined,"local","1");
  const input = {operation_id:uuidv7(),folder_id:folder.id,title:""};
  const note = await createLocalMetadata(env.DB,input,undefined,"1"); return { folder,note,input };
}
it("keeps local content empty and creation retries stable; rejects legacy writes and bodies",async () => {
  const {note,input,folder} = await seed();
  expect(note.storage).toBe("local"); expect(note.title).toBe(""); expect(note.snippet).toBe("");
  expect((await createLocalMetadata(env.DB,input,undefined,"1")).id).toBe(note.id);
  await expect(patchLocalMetadata(env.DB,note.id,{operation_id:uuidv7(),expected_revision:1,touch:true})).rejects.toMatchObject({code:"LOCAL_CLIENT_UPGRADE_REQUIRED"});
  await expect(createNote(env.DB,{operation_id:uuidv7(),folder_id:folder.id,content_schema_version:1,content:{type:"doc",content:[]}})).rejects.toMatchObject({code:"LOCAL_CONTENT"});
  await expect(patchNote(env.DB,note.id,{operation_id:uuidv7(),expected_revision:1,pinned:true})).rejects.toMatchObject({code:"LOCAL_CONTENT"});
  await expect(createManualVersion(env.DB,note.id,uuidv7())).rejects.toMatchObject({code:"LOCAL_CONTENT"});
});
it("updates only intended metadata and never creates remote history or body search",async () => {
  const {note} = await seed();
  const saved = await patchLocalMetadata(env.DB,note.id,{operation_id:uuidv7(),expected_revision:1,title:"Visible title"},undefined,"1");
  await patchLocalMetadata(env.DB,note.id,{operation_id:uuidv7(),expected_revision:saved.applied_revision!,starred:true},undefined,"1");
  expect((await getNote(env.DB,note.id)).title).toBe("Visible title");
  expect((await listNotes(env.DB,{q:"Visible title"})).items.some(item=>item.id===note.id)).toBe(true);
  expect((await env.DB.prepare("SELECT normalized_text FROM uranus_note_search WHERE note_id=?").bind(note.id).first())?.normalized_text).toBe("");
  expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM uranus_note_versions WHERE note_id=?").bind(note.id).first())?.n).toBe(0);
  await expect(patchLocalMetadata(env.DB,note.id,{operation_id:uuidv7(),expected_revision:1,title:"stale"},undefined,"1")).rejects.toMatchObject({code:"REVISION_CONFLICT"});
  expect((await getNote(env.DB,note.id)).title).toBe("Visible title");
});
it("atomically rejects storage changes and cross-storage moves, including SQL bypass attempts",async () => {
  const {note,folder} = await seed();
  await expect(patchLocalMetadata(env.DB,note.id,{operation_id:uuidv7(),expected_revision:1,folder_id:1},undefined,"1")).rejects.toMatchObject({code:"STORAGE_MISMATCH"});
  await expect(env.DB.prepare("UPDATE uranus_notes SET folder_id=1 WHERE id=?").bind(note.id).run()).rejects.toThrow("STORAGE_MISMATCH");
  await expect(env.DB.prepare("UPDATE uranus_notes SET storage='remote' WHERE id=?").bind(note.id).run()).rejects.toThrow("STORAGE_IMMUTABLE");
  await expect(env.DB.prepare("UPDATE uranus_notes SET snippet='private' WHERE id=?").bind(note.id).run()).rejects.toThrow("LOCAL_CONTENT");
  await expect(deleteFolder(env.DB,folder.id,undefined,"1")).rejects.toMatchObject({code:"FOLDER_NOT_EMPTY"});
});
it("excludes local notes from automatic expiry and restores within the same storage",async () => {
  const {note,folder} = await seed();
  const deleted = await changeDeletedState(env.DB,note.id,{operation_id:uuidv7(),expected_revision:1},false,undefined,"1");
  await env.DB.prepare("UPDATE uranus_notes SET deleted_at=1 WHERE id=?").bind(note.id).run(); await discoverExpiredTrash(env.DB);
  expect((await env.DB.prepare("SELECT purge_pending FROM uranus_notes WHERE id=?").bind(note.id).first())?.purge_pending).toBe(0);
  const restored = await changeDeletedState(env.DB,note.id,{operation_id:uuidv7(),expected_revision:deleted.revision},true,undefined,"1");
  expect(restored.folderId).toBe(folder.id); expect(restored.storage).toBe("local");
});
it("freezes empty-trash targets at acceptance and produces per-note completion only after actual deletion",async () => {
  const {note} = await seed();
  await changeDeletedState(env.DB,note.id,{operation_id:uuidv7(),expected_revision:1},false,undefined,"1");
  const accepted = await queueEmptyTrash(env.DB,uuidv7(),undefined,"1");
  const later = await createNote(env.DB,{operation_id:uuidv7(),content_schema_version:1});
  await changeDeletedState(env.DB,later.id,{operation_id:uuidv7(),expected_revision:1},false,undefined,"1");
  const initial = await getJobTargets(env.DB,accepted.job_id,0,100);
  expect(initial.items.some(item=>item.noteId===later.id)).toBe(false);
  expect(initial.items.find(item=>item.noteId===note.id)?.status).not.toBe("succeeded");
  for (let i=0;i<5;i++) { await env.DB.prepare("UPDATE uranus_maintenance_jobs SET next_attempt_at=0 WHERE status='queued'").run(); await processMaintenance(env.DB,env.UPLOADS); }
  const finished = await getJobTargets(env.DB,accepted.job_id,0,100);
  expect(finished.items.find(item=>item.noteId===note.id)?.status).toBe("succeeded");
  await expect(getNote(env.DB,note.id)).rejects.toMatchObject({code:"NOTE_NOT_FOUND"});
  expect((await getNote(env.DB,later.id)).deletedAt).not.toBeNull();
});
