// Locks the abort-reason fix and the clearAll reset.
//
// Real bug this guards: `makeAbort('ceiling')` created a DOMException whose
// reason lived in `.message`, but the fetch catch read `e.__why`, so a stall or
// a ceiling abort was ALWAYS reported as the generic "Failed to fetch". This
// test proves the reason survives onto the error object.
import assert from 'node:assert';
import { createQueueRunner } from '../src/lib/queue-runner.js';

function store(initial = []) {
  let q = JSON.parse(JSON.stringify(initial));
  return { load: async () => JSON.parse(JSON.stringify(q)), persist: async (n) => { q = n; }, raw: () => q };
}

// 1) A fetch that aborts with our reason must surface as "دانلود طول کشید".
{
  const ac = new AbortController();
  const aborted = new Error('aborted');
  aborted.name = 'AbortError';
  aborted.__why = 'ceiling';

  const r = createQueueRunner({
    telegram: { isAuthorized: async () => true, addGifToSaved: async () => ({}) },
    load: store().load,
    persist: store().persist,
    fetchImpl: async () => { throw aborted; },
    downloadTries: 1,
  });

  await r.enqueueAll([{ url: 'https://video.twimg.com/tweet_video/777.mp4', type: 'gif' }], 'x');
  await r.processQueue('test');
  const item = (await r.getQueue())[0];
  assert.equal(item.state, 'error');
  assert.ok(
    /طول کشید/.test(String(item.detail || '')),
    `a ceiling abort must report "دانلود طول کشید", got: ${item.detail}`,
  );
  console.log('  ✓ ceiling/stall abort reports the real reason, not "Failed to fetch"');
}

// 2) clearAll wipes the queue (used by a full reset).
{
  const s = store([{ id: 'a', url: 'u', state: 'done', createdAt: 1 }]);
  const r = createQueueRunner({
    telegram: { isAuthorized: async () => true, addGifToSaved: async () => ({}) },
    load: s.load,
    persist: s.persist,
    fetchImpl: async () => ({ ok: true, headers: { get: () => '1' }, body: null, arrayBuffer: async () => new ArrayBuffer(1) }),
  });
  assert.equal((await r.getQueue()).length, 1);
  await r.clearAll();
  assert.equal((await r.getQueue()).length, 0, 'clearAll empties the queue');
  assert.equal(s.raw().length, 0, 'clearAll persists the empty queue');
  console.log('  ✓ clearAll empties and persists the queue');
}

console.log('\nABORT/RESET TESTS PASSED');
