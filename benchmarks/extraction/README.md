# ORBIT local extraction benchmark (parked experiment)

> **Status:** Deferred. This is optional research tooling from an earlier local-model exploration. It is not part of the active V1 architecture, product roadmap, release gates or acceptance criteria. ORBIT will use a hosted AI provider through its provider-neutral adapter. We are not building or training an ORBIT-owned mini model.

The harness is retained in case a future, separately approved experiment needs to compare local inference. Do not download a model, prepare a private corpus or run this benchmark as part of normal ORBIT development. Do not delay the hosted-AI product path for this experiment.

## What is in this directory

- `score.py`: deterministic scorer for a human-adjudicated extraction run.
- `run_llama_server.py`: sequential JSONL runner for a local llama.cpp-compatible server. It refuses non-loopback URLs.
- `candidate.schema.json`: constrained model response schema.
- `extract_prompt.txt`: frozen extraction prompt. Record its SHA-256 for every run.
- `DEVICE_SETUP_ANDROID.md`: historical Android/Termux experiment procedure.
- `*.example.jsonl`: synthetic format examples only.

The examples are synthetic. Do not treat them as benchmark evidence. Current binding product and architecture choices are in `docs/DECISIONS.md`, `docs/PRODUCT.md` and `docs/TASKS.md`.
