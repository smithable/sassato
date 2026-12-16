# Reproducible local benchmark

Measured 2026-12-15 on Node 24.24.0, SQLite 3.54.1, Linux/WSL2
6.18.58.1-microsoft-standard-WSL2, Intel Core Ultra 7 265H (16 logical CPUs),
31.1 GiB RAM. Load averages at completion: 0.93 / 1.11 / 0.85.
Database uses native project storage, WAL and synchronous FULL.

Dataset: 10,000 tasks, 100,000 messages, 10,000 facts and 120,000 audit events.
The source and audit rows produce 240,000 searchable documents. The checkpointed
initial database was 138,899,456 bytes. Synthetic bulk seeding took 7.8 seconds;
that bulk speed is not representative of individual durable writes.

| Operation | Samples | p50 ms | p95 ms |
| --- | ---: | ---: | ---: |
| Fresh-process CLI context | 12 | 97.963 | 116.581 |
| Indexed search | 100 | 3.603 | 4.777 |
| Status | 100 | 1.938 | 2.826 |
| Durable message + receipt + audit write | 100 | 2.830 | 6.391 |
| Search with concurrent writer | 200 | 3.207 | 4.272 |
| Status with concurrent writer | 200 | 1.886 | 2.971 |
| Write with concurrent readers | 100 | 3.111 | 6.974 |

Concurrent phase: two reader processes and one writer, 100 iterations each, 546 ms
elapsed. Total benchmark: 10.5 seconds. Search queries match about 2,400 documents
by indexed cohort token and return the top 20 ranked BM25 snippets. Broad terms
matching every document may cost more. Cold CLI means a fresh Node process, not
an evicted OS page cache. Measurements share a machine with other work and are
not a service-level guarantee.

The benchmark does not run `ANALYZE`, because sassato never does: SQLite's statistics
change its query plans, and earlier runs that had them hid a slow `context` query.

Run `npm run bench`. It creates an isolated synthetic database and JSON results under
`.artifacts/benchmark-<timestamp>/`. It never uses the default/live database. The script
records runtime, SQLite, machine, dataset, percentiles and method with every run.

Conclusion: the measured CLI startup and query costs are small enough for startup
and task-transition checks. Most of a command's time is Node starting and loading the
CLI's modules, not the database, so a daemon or in-memory cache is not justified. No
constant polling is necessary. Future workload evidence can revisit that choice.
