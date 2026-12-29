-- PPTX/XLSX uploads: widen the private textbook bucket's allowed
-- MIME types from PDF-only (0003) to PDF + PowerPoint + Excel.
-- Run BEFORE merging the PPTX/XLSX upload PR: until this runs, Office
-- uploads are refused by storage and the app says so honestly.
-- Policies from 0003 (owner-folder only, never public) are unchanged.
-- Macro-enabled types (.pptm/.xlsm) are deliberately NOT allowed.
update storage.buckets
set allowed_mime_types = array[
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
]
where id = 'colosseum-textbooks';
