# Chat with my notes

Tiny RAG over this repo's `.md`/`.ts` files. Local embeddings (MiniLM, 384-d) → pgvector (HNSW, cosine) → Claude answers from the top 5 chunks.

```
docker compose up -d      # pgvector on :5433
npm install
npm run ingest            # chunk + embed + store (re-runs fully)
npm run ask -- "How does my LRU cache evict?"
npm run chat              # REPL
```

`ANTHROPIC_API_KEY` is optional: without it, `ask` prints the retrieved chunks instead of a synthesized answer.
