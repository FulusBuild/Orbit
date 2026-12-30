# ORBIT local extraction benchmark

This benchmark must pass before the wider V1 application is built.

## What is in this directory

- `score.py`: deterministic scorer for a human-adjudicated extraction run.
- `gold.example.jsonl`: schema example for the manually labelled reference set.
- `predictions.example.jsonl`: schema example for one model run.
- `judgments.example.jsonl`: schema example for human adjudication.

The examples are synthetic. Do not treat them as benchmark evidence.

## Dataset handling

Use at least 50 independent conversation exports or documents and at least 500 manually labelled expected memories. Include useful memories, repeated facts, contradictions, irrelevant details and passages that must not become memories.

The real corpus must remain private and must not be committed to Git. Keep it outside this repository or in an encrypted, access-controlled location. Redact identifying details before sharing a corpus with anyone who does not need the originals.

## Run protocol

1. Freeze and record the corpus version.
2. Freeze the model artifact/revision, runtime, prompt, extraction schema and chunking version.
3. Run extraction without tuning on the held-out evaluation documents.
4. Save raw structured predictions and run metadata.
5. Have a human adjudicate every prediction against the source and map supported predictions to gold IDs.
6. Run `python3 benchmarks/extraction/score.py --gold GOLD.jsonl --predictions PREDICTIONS.jsonl --judgments JUDGMENTS.jsonl`.
7. Separately evaluate duplicate detection with manually labelled duplicate/non-duplicate pairs. Do not infer duplicate quality from extraction precision.

## Adjudication rules

- A prediction is supported only if the source explicitly supports the meaning of the candidate.
- A plausible inference is not a supported stated fact. It may be labelled supported only when the candidate is explicitly marked `inferred` and the evaluation rubric allows that inference.
- A prediction must not add dates, quantities, names, causal claims or certainty absent from the source. Every candidate must cite a non-empty source passage ID; missing attribution is a schema failure.
- `matched_gold_id` identifies the one reference memory represented by a supported prediction. Multiple predictions mapped to one gold item count only once toward recall and should be investigated as duplicates.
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

Report numerator, denominator and confidence interval where applicable. A single aggregate score must not hide weak performance on a document type or memory category. The quality bar is a proposed gate, not a claim that any model has passed it.

## Hardware record

For every run, record:

- CPU model and core count.
- Total and available RAM.
- GPU and VRAM, if any.
- Operating system.
- Model artifact and quantization.
- Runtime and version.
- Peak resident memory.
- Total processing time and per-document timing.
- Failures, timeouts and retries.

The target low-cost reference profile is 4 CPU cores, 8 GB RAM and no dedicated GPU. Also record results on the actual target device before choosing a production model.
