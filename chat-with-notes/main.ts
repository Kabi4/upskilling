// Chat with my notes: chunk repo -> embed locally -> store in pgvector -> retrieve -> (optionally) answer with Claude.
//   npm run ingest            index the repo
//   npm run ask -- "question" one-shot
//   npm run chat              REPL
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, extname, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import pg from "pg";
import { pipeline } from "@huggingface/transformers";
import Anthropic from "@anthropic-ai/sdk";

const ROOT = resolve(import.meta.dirname, "..");
const DB_URL = process.env.DATABASE_URL ?? "postgres://postgres:notes@localhost:5433/notes";
const EXTS = new Set([".md", ".ts"]);
const SKIP = new Set(["node_modules", ".git", "dist", "build", "chat-with-notes"]);
const DIM = 384; // all-MiniLM-L6-v2
const TOP_K = 5;

const db = new pg.Pool({ connectionString: DB_URL });
let embedder: any;
async function embed(texts: string[]): Promise<number[][]> {
  embedder ??= await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2");
  const out = await embedder(texts, { pooling: "mean", normalize: true });
  return out.tolist();
}
const vec = (v: number[]) => `[${v.join(",")}]`;

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (EXTS.has(extname(p))) yield p;
  }
}

// Split on blank lines, then pack paragraphs up to ~MAX chars.
function chunk(text: string, MAX = 900): string[] {
  const chunks: string[] = [];
  let cur = "";
  for (const para of text.split(/\n\s*\n/)) {
    if (cur && cur.length + para.length > MAX) { chunks.push(cur.trim()); cur = ""; }
    cur += para + "\n\n";
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

async function ingest() {
  await db.query("CREATE EXTENSION IF NOT EXISTS vector");
  await db.query(`CREATE TABLE IF NOT EXISTS chunks (
    id SERIAL PRIMARY KEY, path TEXT NOT NULL, idx INT NOT NULL,
    content TEXT NOT NULL, embedding vector(${DIM}) NOT NULL)`);
  await db.query("CREATE INDEX IF NOT EXISTS chunks_emb ON chunks USING hnsw (embedding vector_cosine_ops)");
  await db.query("TRUNCATE chunks"); // tiny corpus: full re-index is simplest

  let total = 0;
  for (const file of walk(ROOT)) {
    const path = relative(ROOT, file);
    const parts = chunk(readFileSync(file, "utf8"));
    if (!parts.length) continue;
    // prefix path so "lru cache" queries match lru-cache/main.ts chunks
    const embs = await embed(parts.map((p) => `${path}\n${p}`));
    for (let i = 0; i < parts.length; i++) {
      await db.query("INSERT INTO chunks (path, idx, content, embedding) VALUES ($1,$2,$3,$4)",
        [path, i, parts[i], vec(embs[i])]);
    }
    total += parts.length;
    console.log(`${path}: ${parts.length} chunks`);
  }
  console.log(`Indexed ${total} chunks.`);
}

async function retrieve(q: string) {
  const [e] = await embed([q]);
  const { rows } = await db.query(
    `SELECT path, idx, content, 1 - (embedding <=> $1) AS score
     FROM chunks ORDER BY embedding <=> $1 LIMIT ${TOP_K}`, [vec(e)]);
  return rows as { path: string; idx: number; content: string; score: number }[];
}

async function ask(q: string) {
  const hits = await retrieve(q);
  const sources = hits.map((h) => `${h.path}#${h.idx} (${h.score.toFixed(2)})`).join("\n  ");
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log("(set ANTHROPIC_API_KEY for a synthesized answer; showing top matches)\n");
    for (const h of hits) console.log(`--- ${h.path}#${h.idx} (${h.score.toFixed(2)})\n${h.content}\n`);
    return;
  }
  const context = hits.map((h) => `<note path="${h.path}">\n${h.content}\n</note>`).join("\n");
  const stream = new Anthropic().messages.stream({
    model: "claude-sonnet-5-5",
    max_tokens: 1024,
    system: "Answer using only the provided notes. If they don't contain the answer, say so. Mention file paths you relied on.",
    messages: [{ role: "user", content: `${context}\n\nQuestion: ${q}` }],
  });
  stream.on("text", (t) => process.stdout.write(t));
  await stream.finalMessage();
  console.log(`\n\nSources:\n  ${sources}`);
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === "ingest") await ingest();
    else if (cmd === "ask" && rest.length) await ask(rest.join(" "));
    else if (cmd === "chat") {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      for (;;) {
        const q = (await rl.question("\n> ")).trim();
        if (!q || q === "exit") break;
        await ask(q);
      }
      rl.close();
    } else console.log('usage: ingest | ask "question" | chat');
  } finally {
    await db.end();
  }
}
main();
