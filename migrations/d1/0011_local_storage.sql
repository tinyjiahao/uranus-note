ALTER TABLE uranus_folders ADD COLUMN storage TEXT NOT NULL DEFAULT 'remote' CHECK(storage IN ('remote','local'));
ALTER TABLE uranus_notes ADD COLUMN storage TEXT NOT NULL DEFAULT 'remote' CHECK(storage IN ('remote','local'));
CREATE TRIGGER uranus_folder_storage_immutable BEFORE UPDATE OF storage ON uranus_folders
WHEN NEW.storage <> OLD.storage BEGIN SELECT RAISE(ABORT, 'STORAGE_IMMUTABLE'); END;
CREATE TRIGGER uranus_note_storage_immutable BEFORE UPDATE OF storage ON uranus_notes
WHEN NEW.storage <> OLD.storage BEGIN SELECT RAISE(ABORT, 'STORAGE_IMMUTABLE'); END;
CREATE TRIGGER uranus_note_storage_insert BEFORE INSERT ON uranus_notes
WHEN NOT EXISTS (SELECT 1 FROM uranus_folders f WHERE f.id=NEW.folder_id AND f.user_id IS NEW.user_id AND f.storage=NEW.storage)
BEGIN SELECT RAISE(ABORT, 'STORAGE_MISMATCH'); END;
CREATE TRIGGER uranus_note_storage_move BEFORE UPDATE OF folder_id,user_id ON uranus_notes
WHEN NOT EXISTS (SELECT 1 FROM uranus_folders f WHERE f.id=NEW.folder_id AND f.user_id IS NEW.user_id AND f.storage=NEW.storage)
BEGIN SELECT RAISE(ABORT, 'STORAGE_MISMATCH'); END;
CREATE TRIGGER uranus_local_content_insert BEFORE INSERT ON uranus_notes
WHEN NEW.storage='local' AND (NEW.snippet<>'' OR NEW.content_json<>'{"type":"doc","content":[{"type":"paragraph"}]}')
BEGIN SELECT RAISE(ABORT, 'LOCAL_CONTENT'); END;
CREATE TRIGGER uranus_local_content_update BEFORE UPDATE OF content_json,snippet ON uranus_notes
WHEN NEW.storage='local' AND (NEW.snippet<>'' OR NEW.content_json<>'{"type":"doc","content":[{"type":"paragraph"}]}')
BEGIN SELECT RAISE(ABORT, 'LOCAL_CONTENT'); END;
CREATE TRIGGER uranus_local_attachment_insert BEFORE INSERT ON uranus_attachments
WHEN EXISTS (SELECT 1 FROM uranus_notes WHERE id=NEW.note_id AND storage='local')
BEGIN SELECT RAISE(ABORT, 'LOCAL_CONTENT'); END;
CREATE TRIGGER uranus_local_version_insert BEFORE INSERT ON uranus_note_versions
WHEN EXISTS (SELECT 1 FROM uranus_notes WHERE id=NEW.note_id AND storage='local')
BEGIN SELECT RAISE(ABORT, 'LOCAL_CONTENT'); END;
