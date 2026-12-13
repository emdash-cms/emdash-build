# Interrupted legacy interview

`legacy-interview.json` captures a synthetic project written by BuilderAgent at `835bf00`, with Agents `0.33.0` and AI Chat `0.12.2`. The recorder sends the opening brief, waits for the first interview text to reach the client stream, flushes the SDK's chunk buffer, and finishes simulated setup while the interview is still open. It exports the Durable Object's SQL, KV entries and alarm before aborting the instance.

The replay loads the saved data before starting a cold BuilderAgent. It fixes the application clock at the capture time so the old turn remains fresh, and explicitly triggers the restored alarm. The pinned SDK retains the unfinished interview reply separately from the completed builder reply. The client projects both into one generation card.

Keep the committed capture when testing an SDK upgrade. To reproduce it on the recorded dependencies, run the opt-in recorder.

```sh
VITE_CAPTURE_LEGACY_INTERVIEW=1 ./node_modules/.bin/vitest run --config vitest.worker.config.ts \
  test/legacy-interview-recovery.worker.test.ts \
  --disableConsoleIntercept -t 'records legacy storage' > /tmp/emdash-legacy-interview.log
```

Copy the JSON after `LEGACY_INTERVIEW_STORAGE=` into `legacy-interview.json` and format it with `./node_modules/.bin/oxfmt test/fixtures/legacy-interview.json`. A new capture has fresh IDs and timestamps.
