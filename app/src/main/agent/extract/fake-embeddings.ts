/**
 * Test stand-in for embeddings.ts: words hashed into a normalised vector, so texts that share words score close.
 * Lets tests run the passage path without the ONNX worker. Used only from vi.mock in tests.
 */
const DIM = 256;
const vec = (text: string): number[] => {
  const v = new Array<number>(DIM).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    let h = 0;
    for (const c of w.replace(/s$/, "")) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    v[h % DIM]! += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};
export const fakeEmbeddings = {
  MODEL_NAME: "fake-bow",
  EMBEDDING_DIM: DIM,
  embedText: async (t: string) => vec(t),
  embedBatch: async (ts: string[]) => ts.map(vec),
};
