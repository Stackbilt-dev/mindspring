-- For counting the chunks of a notebook without reading every chunk.
CREATE INDEX idx_chunks_notebook ON chunks(notebook_id);
