import { expect, it, vi } from "vitest";
import { createLocalSummaries, type LocalSummary } from "../../src/local/summaries";

const wait = () => new Promise(resolve => setTimeout(resolve, 10));
function harness() {
  const stored = new Map<number, string>(), reads: number[][] = [];
  const summaries = createLocalSummaries(async ids => { reads.push(ids); return ids.map(id => stored.has(id) ? { text: stored.get(id)! } : null); });
  return { stored, reads, summaries };
}

it("batches same-tick requests into one read and tells missing bodies from pending ones", async () => {
  const { stored, reads, summaries } = harness();
  stored.set(12, "first body"); stored.set(13, "second body");
  const changes = vi.fn(); const stop = summaries.subscribe(changes);
  summaries.request(12); summaries.request(999); summaries.request(13); summaries.request(12);
  expect(summaries.get(12)).toBeUndefined();
  await vi.waitFor(() => expect(summaries.get(13)).toEqual({ text: "second body" }));
  expect(summaries.get(12)).toEqual({ text: "first body" }); expect(summaries.get(999)).toBeNull();
  summaries.request(12); summaries.request(999); await wait();
  expect(reads).toEqual([[12, 999, 13]]); expect(changes).toHaveBeenCalled(); stop();
});
it("re-reads a note after its summary is invalidated", async () => {
  const { stored, reads, summaries } = harness(); stored.set(12, "old");
  summaries.request(12); await vi.waitFor(() => expect(summaries.get(12)).toEqual({ text: "old" }));
  stored.set(12, "new"); summaries.invalidate(12);
  expect(summaries.get(12)).toBeUndefined(); summaries.request(12);
  await vi.waitFor(() => expect(summaries.get(12)).toEqual({ text: "new" })); expect(reads).toEqual([[12], [12]]);
});
it("leaves notes without a summary when the read fails and allows a retry", async () => {
  let fail = true; const reads: number[][] = [];
  const summaries = createLocalSummaries(async ids => { reads.push(ids); if (fail) throw new Error("LOCAL_IDENTITY_LOCKED"); return ids.map(() => ({ text: "body" })); });
  summaries.request(12); await vi.waitFor(() => expect(reads).toHaveLength(1)); await wait();
  expect(summaries.get(12)).toBeUndefined();
  fail = false; summaries.request(12); await vi.waitFor(() => expect(summaries.get(12)).toEqual({ text: "body" })); expect(reads).toHaveLength(2);
});
it("drops a read that finishes after the summaries were cleared for an account change", async () => {
  let release: (rows: Array<LocalSummary | null>) => void = () => {};
  const summaries = createLocalSummaries(() => new Promise<Array<LocalSummary | null>>(resolve => { release = resolve; }));
  summaries.request(12);
  await vi.waitFor(() => { release([{ text: "first" }]); expect(summaries.get(12)).toEqual({ text: "first" }); });
  summaries.invalidate(12); summaries.request(12); await wait();
  summaries.clear(); release([{ text: "stale" }]); await wait();
  expect(summaries.get(12)).toBeUndefined();
});
