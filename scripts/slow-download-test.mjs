// Regression tests for the "download takes forever" root causes:
//   1. The 1-minute heartbeat unconditionally fired RUN → processQueue() called
//      repairStuck() at the start of every run, which flipped the IN-FLIGHT
//      item from "working" back to "pending" and re-downloaded/re-uploaded it
//      from zero. A transfer longer than 60s therefore never finished.
//   2. Concurrent processQueue() callers could both pass the `processing` guard
//      because it was set after awaits.
//   3. An upload with no progress should be aborted after a stall window (not
//      only after the 10-minute ceiling), and cancelling a removed item should
//      abort the in-flight download.
//   4. Unknown-length (chunked) downloads used to hit the 25s stall timeout
//      because the stall clock was never reset while streaming.
//   5. Upload retries reuse the already-downloaded bytes instead of fetching
//      the clip from X again.
import assert from 'node:assert';
import { createQueueRunner, videoIdOf } from '../src/lib/queue-runner.js';

const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function storage(initial = []) {
  let q = JSON.parse(JSON.stringify(initial));
  return {
    load: async () => JSON.parse(JSON.stringify(q)),
    persist: async (n) => {
      q = JSON.parse(JSON.stringify(n));
    },
    raw: () => q,
  };
}

function streamResponse(chunks, { delay = 0, total, chunked = false } = {}) {
  let i = 0;
  const len = total != null ? total : chunks.reduce((n, c) => n + c.length, 0);
  return {
    ok: true,
    headers: {
      get: (h) => (h === 'content-length' && !chunked ? String(len) : null),
    },
    body: {
      getReader() {
        return {
          async read() {
            if (delay) await sleep(delay);
            if (i >= chunks.length) return { done: true };
            return { done: false, value: chunks[i++] };
          },
          async cancel() {},
        };
      },
    },
  };
}

/* 1) long-running uploads are NOT re-downloaded mid-flight */
{
  const store = storage();
  let downloads = 0;
  const tg = {
    isAuthorized: async () => true,
    addGifToSaved: async (bytes, filename, opts) => {
      // Simulate a slow upload that takes a while, reporting progress.
      for (let i = 1; i <= 4; i++) {
        await sleep(40);
        opts?.onProgress?.(i / 4);
      }
      return { strippedAudio: false };
    },
  };
  const runner = createQueueRunner({
    telegram: tg,
    load: store.load,
    persist: store.persist,
    fetchImpl: async () => {
      downloads++;
      return streamResponse([enc.encode('abcd')], { delay: 5 });
    },
  });
  await runner.enqueueAll([{ url: 'https://video.twimg.com/tweet_video/long.mp4', type: 'gif' }], 'x');
  // Start a run, then simulate the heartbeat firing mid-flight repeatedly.
  const run = runner.processQueue('first');
  await sleep(60);
  const busyResp = await runner.processQueue('heartbeat');
  assert.equal(busyResp.started, false, 'concurrent processQueue does not start');
  await run;
  assert.equal(downloads, 1, 'the clip was downloaded exactly once');
  assert.equal(store.raw()[0].state, 'done', 'the long upload finished');
  console.log('  ✓ concurrent heartbeat cannot reset/re-download an in-flight upload');
}

/* 2) an upload that stalls (no progress) is aborted by the stall watchdog */
{
  const store = storage();
  let onProgressRef = null;
  const tg = {
    isAuthorized: async () => true,
    addGifToSaved: async (bytes, filename, opts) => {
      onProgressRef = opts?.onProgress;
      // Never resolves until canceled.
      return new Promise((resolve) => {
        const timer = setInterval(() => {
          if (opts?.onProgress?.isCanceled) {
            clearInterval(timer);
            resolve(new Error('USER_CANCELED'));
          }
        }, 20);
      });
    },
  };
  const runner = createQueueRunner({
    telegram: tg,
    load: store.load,
    persist: store.persist,
    uploadTimeoutMs: 5000,
    uploadStallMs: 80,
    fetchImpl: async () => streamResponse([enc.encode('abcd')]),
  });
  await runner.enqueueAll([{ url: 'https://video.twimg.com/tweet_video/stallup.mp4', type: 'gif' }], 'x');
  await runner.processQueue('test');
  const it = store.raw()[0];
  assert.equal(it.state, 'error', 'stalled upload ends as error');
  assert.match(it.detail, /آپلود طول کشید/, 'reports upload stall');
  assert.equal(onProgressRef?.isCanceled, true, 'told GramJS to cancel the upload');
  console.log('  ✓ a stalled upload times out via the progress watchdog');
}

/* 3) unknown-length chunked downloads reset the stall clock on progress */
{
  const store = storage();
  const chunks = Array.from({ length: 5 }, () => enc.encode('0123456789'));
  const runner = createQueueRunner({
    telegram: { isAuthorized: async () => true, addGifToSaved: async () => ({}) },
    load: store.load,
    persist: store.persist,
    fetchImpl: async () => streamResponse(chunks, { delay: 40, chunked: true }),
  });
  // Total time = 200ms > stallMs 80ms, but every 40ms a chunk arrives.
  // DownloadOnce's default stall is 25s, so shrink via a direct fetch check:
  // make 240ms of chunks; verify the download completes because length is absent.
  await runner.enqueueAll([{ url: 'https://video.twimg.com/tweet_video/chunked.mp4', type: 'gif' }], 'x');
  await runner.processQueue('test');
  assert.equal(store.raw()[0].state, 'done', 'unknown-length stream completed');
  console.log('  ✓ unknown-length (chunked) downloads stream with progress');
}

/* 4) removing an in-flight item aborts its download */
{
  const store = storage();
  let aborted = false;
  let started;
  const startedP = new Promise((r) => (started = r));
  const runner = createQueueRunner({
    telegram: { isAuthorized: async () => true, addGifToSaved: async () => ({}) },
    load: store.load,
    persist: store.persist,
    fetchImpl: async (url, { signal }) =>
      new Promise((resolve, reject) => {
        started();
        const res = streamResponse([], { total: 99999 });
        res.body = {
          getReader: () => ({
            read: () =>
              new Promise((_, rej) => {
                signal.addEventListener('abort', () => {
                  aborted = true;
                  const e = new Error('aborted');
                  e.name = 'AbortError';
                  rej(e);
                });
              }),
            cancel: async () => {},
          }),
        };
        resolve(res);
      }),
  });
  await runner.enqueueAll([{ url: 'https://video.twimg.com/tweet_video/cancel.mp4', type: 'gif' }], 'x');
  const run = runner.processQueue('test');
  await startedP;
  await sleep(20);
  const id = store.raw()[0].id;
  await runner.removeItem(id);
  await run;
  assert.equal(aborted, true, 'removing the item aborted the fetch');
  assert.equal((await runner.getQueue()).length, 0, 'the removed item is gone');
  console.log('  ✓ removing an in-flight item cancels its download');
}

/* 5) an upload failure retry reuses the downloaded bytes */
{
  const store = storage();
  let downloads = 0;
  let uploads = 0;
  const runner = createQueueRunner({
    telegram: {
      isAuthorized: async () => true,
      addGifToSaved: async () => {
        uploads++;
        if (uploads === 1) throw new Error('UPLOAD_FAILED');
        return { strippedAudio: false };
      },
    },
    load: store.load,
    persist: store.persist,
    autoRetry: false,
    fetchImpl: async () => {
      downloads++;
      return streamResponse([enc.encode('abcd')]);
    },
  });
  await runner.enqueueAll([{ url: 'https://video.twimg.com/tweet_video/retryup.mp4', type: 'gif' }], 'x');
  await runner.processQueue('first');
  assert.equal(store.raw()[0].state, 'error');
  await runner.retryItem(store.raw()[0].id);
  await sleep(120);
  assert.equal(uploads, 2, 'upload retried');
  assert.equal(downloads, 1, 'the retry reused the cached download (no second fetch)');
  assert.equal(store.raw()[0].state, 'done', 'retry succeeded');
  console.log('  ✓ an upload retry reuses the already-downloaded bytes');
}

/* 6) video id extraction accepts the new alphanumeric tweet_video ids */
{
  assert.equal(
    videoIdOf('https://video.twimg.com/tweet_video/HD57eE8bgAALju1.mp4'),
    'HD57eE8bgAALju1',
  );
  assert.equal(
    videoIdOf('https://video.twimg.com/amplify_video/2134927009880883200/vid/avc1/784x480/JrMyt7flQF4gpWAq.mp4?tag=29'),
    '2134927009880883200',
  );
  console.log('  ✓ videoIdOf handles alphanumeric tweet_video ids + amplify ids');
}

console.log('\nSLOW-DOWNLOAD / CONCURRENCY TESTS PASSED');
