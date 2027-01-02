# Red-team Stage A — resource/cost controls

- Study-set/textbook: durable idempotency claim + credit peek before storage download/extraction; extraction gate throttled (60 starts/user/hour); generation gate (2 global, 1/user, queue 4/20s) held download-through-provider; markdown path drops the file buffer.
- Transcript: per-user gate (2 global, 1/user, 30 starts/hour) incl. free local parsing; text files ≤1 MiB; parser caps 1M chars / 5,000 lines / 200 rows / 12 fields.
- Aggregate provider concurrency: assistant/agent/photo share a 6-slot gate, queue 12/20s (single instance).
- Slow bodies: route deadline signal reaches body readers; 15s idle timeout cancels the stream.
- Supabase calls: 60s fetch ceiling.
Remaining: parser worker isolation (Stage B), mandatory payload-bound idempotency (Stage C), global provider budget across instances.
