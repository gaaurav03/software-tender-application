-- Documents beyond PDF (EC-25, EC-27): where a page came from inside a ZIP or workbook, and how sure OCR was.
alter table document_pages add column label text;
alter table document_pages add column confidence real;
alter table documents add column format text;        -- pdf | docx | xlsx | zip | png | jpeg | text
alter table documents add column notes jsonb not null default '[]';
alter table documents add column parent_document_id uuid references documents(id); -- attachment found inside this document
