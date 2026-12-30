# ORBIT local extraction benchmark

This benchmark must pass before the wider V1 application is built. The harness runs a local model; a human still labels the gold memories and adjudicates every candidate.

## What is in this directory

- `score.py`: deterministic scorer for a human-adjudicated extraction run.
- `run_llama_server.py`: sequential JSONL runner for a local llama.cpp-compatible server. It refuses non-loopback URLs.
- `candidate.schema.json`: constrained model response schema.
- `extract_prompt.txt`: frozen extraction prompt. Record its SHA-256 for every run.
- `DEVICE_SETUP_ANDROID.md`: initial Android/Termux test procedure.
- `*.example.jsonl`: synthetic format examples only.

The examples are synthetic. Do not treat them as benchmark evidence.

## Initial model candidate

Start with Liquid AI LFM2.5-1.2B-Instruct GGUF, Q4_K_M (published file size about 731 MB). Its publisher positions the model for on-device deployment and data extraction. This is only a first candidate, not a production selection. It has a custom LFM Open License with a commercial-use revenue condition; check the current licence before product adoption. Its model card lists eight languages and does not establish extraction quality for Yoruba or the full ORBIT language mix.

Model page: https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct-GGUF  
License: https://www.liquid.ai/lfm-license

## Dataset and privacy

Use at least 50 independent conversation exports or documents and at least 500 manually labelled expected memories. Include useful memories, repeated facts, contradictions, irrelevant details and passages that must not become memories. Keep the held-out set separate at the document/thread level.

The real corpus, predictions and adjudications must remain private and must not be committed to Git. Keep them outside the repository or under the ignored `benchmarks/extraction/private/` path. Do not put private conversation exports in issues or pull requests.

For conversation exports, preserve speaker labels. The prompt treats USER statements as evidence about the user and does not attribute assistant advice or guesses to the user. General documents must not be presumed to describe the user.

## Input format

One JSON object per line, one passage/chunk per row:

```json
{"document_id":"doc-001","source_passage_id":"doc-001-p001","text":"[USER] I prefer concise answers.\n[ASSISTANT] Understood."}
```

Use stable document and passage IDs. Aim for chunks around 600-1,200 tokens while preserving paragraph and speaker boundaries. The example line is synthetic.

## Run protocol

1. Freeze the private corpus version and split documents into development (70%) and held-out test (30%). Keep the same conversation/thread in one split.
2. Freeze the model artifact and SHA-256, quantization, llama.cpp version, prompt, schema and chunking version.
3. Run extraction against development data first. Tune only on development data.
4. Freeze the full configuration, then run held-out test data once.
5. Keep the generated predictions and metadata private.
6. Have a human label the gold memories before looking at predictions, then adjudicate every generated candidate against its source.
7. Run `python3 benchmarks/extraction/score.py --gold GOLD.jsonl --predictions PREDICTIONS.jsonl --judgments JUDGMENTS.jsonl`.
8. Separately evaluate duplicate detection with manually labelled duplicate/non-duplicate pairs. Do not infer duplicate quality from extraction precision.

For the Android first run, follow `DEVICE_SETUP_ANDROID.md`. The runner writes candidate JSONL and a metadata sidecar. Its OS memory snapshot is not a reliable measurement of model-process peak RSS; record memory and thermal behavior separately.

## Adjudication rules

- A prediction is supported only if the source passage supports the meaning of the candidate.
- A plausible inference is not a supported stated fact. It may be labelled supported only when the candidate is explicitly marked `inferred` and the written rubric allows that inference.
- A prediction must not add dates, quantities, names, causal claims or certainty absent from the source.
- The runner attaches the exact source passage ID supplied with the input chunk. A human must verify that the passage actually supports the candidate.
- `matched_gold_id` identifies the one reference memory represented by a supported candidate. Multiple predictions mapped to one gold item count only once toward recall and should be investigated as duplicates.
- `source_attribution_correct` is true only when the cited passage actually supports the prediction.
- Every prediction must be adjudicated. Missing judgments are a benchmark failure, not silently ignored.

## Initial acceptance targets

- Candidate precision: >= 85%.
- Candidate recall: >= 75%.
- Source attribution accuracy: >= 99%.
- Unsupported/invented candidate rate: <= 1%.
- Structured output validity: >= 99%.
- Duplicate detection precision: >= 90% on a separately labelled pair set.
- Successful processing rate: >= 98%.

Report numerator, denominator and confidence interval where applicable. A single aggregate score must not hide weak performance on a document type or memory category. The quality bar is a proposed gate, not a claim that any model has passed it. Small test sets should not be treated as conclusive simply because point estimates exceed the thresholds.

## Hardware record

For every run, record CPU model/core count, total and available RAM, GPU/VRAM, OS, model artifact and quantization, model file SHA-256, runtime version, context size, threads, peak model process memory, temperature/thermal throttling, battery drain, total processing time, per-document timing, failures, timeouts and retries.

The target low-cost reference profile is 4 CPU cores, 8 GB RAM and no dedicated GPU. Also record results on the actual target device before choosing a production model.
