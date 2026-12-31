# Historical device benchmark: Android + Termux

> **Parked experiment — not part of active V1 work.** This procedure is retained only as a reproducibility record for the earlier local-model exploration. Do not download a model, prepare a private corpus or run this benchmark as part of normal ORBIT development. The active product uses a hosted AI provider through the provider-neutral adapter; see [the benchmark status](README.md) and [current product decisions](../../docs/DECISIONS.md).

This is an experiment, not a production model decision. The initial candidate is Liquid AI **LFM2.5-1.2B-Instruct-GGUF, Q4_K_M**. The official GGUF is listed at about 731 MB, and the publisher recommends LFM2.5 for on-device use and data extraction. It is licensed under the LFM Open License, which includes a commercial-use revenue condition; reassess the licence before choosing it for ORBIT production.

The vivo Nigeria specification lists the V23 5G with a Dimensity 920 and 8 GB RAM. Verify the actual phone variant before testing. Start with CPU inference, a 4,096-token context and one request at a time. Do not assume the phone's NPU is used by llama.cpp.

## 1. Prepare Termux

Install Termux from its official GitHub releases or F-Droid. Open Termux and run:

```sh
pkg update && pkg upgrade -y
pkg install python llama-cpp git
python --version
llama-server --version
```

If the current Termux mirror does not provide `llama-cpp`, select a mirror with `termux-change-repo`, run `pkg update`, then retry. Do not compile from source as the first approach.

## 2. Download and start the local model

The official model repository offers Q4_K_M (about 731 MB). Download it once; keep the weights in Termux's private home, not in a public/shared downloads folder.

```sh
python -m pip install -U huggingface_hub
mkdir -p ~/models
cd ~/models
hf download LiquidAI/LFM2.5-1.2B-Instruct-GGUF LFM2.5-1.2B-Instruct-Q4_K_M.gguf --local-dir .
```

If `hf` is not installed, use the model's Hugging Face download page to obtain the exact Q4_K_M file and save it under `~/models`.

Start the server:

```sh
termux-wake-lock
llama-server -m ~/models/LFM2.5-1.2B-Instruct-Q4_K_M.gguf -c 4096 -t 4 --host 127.0.0.1 --port 8080
```

Keep the server bound to `127.0.0.1`. Do not expose it to Wi-Fi or the public internet. If the installed binary uses different options, check `llama-server --help` and record the version rather than guessing.

## 3. Prepare the private benchmark corpus

Create `~/orbit-benchmark/private/corpus.jsonl`. Each line must contain one passage/chunk and preserve speaker labels for conversation exports:

```json
{"document_id":"doc-001","source_passage_id":"doc-001-p001","text":"[USER] I prefer concise answers.\\n[ASSISTANT] Understood."}
```

This is only a synthetic format example. Replace it with excerpts from your own permissioned material. Do not upload the real corpus, model outputs or adjudication file to the public ORBIT GitHub repository. Use at least 50 independent documents/exports and 500 human-labelled expected memories before making a quality decision. Keep private files in the ignored `benchmarks/extraction/private/` directory if you clone the repo locally, or outside the repository entirely.

Split by document before testing: 70% development and 30% held-out test. Do not tune the prompt against held-out documents. Keep documents from the same conversation/thread in only one split.

## 4. Run the extraction harness

Copy the ORBIT benchmark files to Termux, install no extra Python packages, and run:

```sh
python run_llama_server.py \\
  --input ~/orbit-benchmark/private/corpus.jsonl \\
  --output ~/orbit-benchmark/private/predictions-lfm25-q4km.jsonl \\
  --model local \\
  --label 'LFM2.5-1.2B-Instruct Q4_K_M / llama.cpp / vivo V23 5G'
```

The runner only permits a loopback HTTP endpoint. Source text is sent to `127.0.0.1`, not a hosted service. It writes private predictions and metadata next to the output file. It does not write private source text into the metadata.

## 5. Human adjudication and scoring

A person must review every generated candidate against the original passage and create one judgment JSONL row per candidate:

```json
{"candidate_id":"<from predictions>","supported":true,"matched_gold_id":"gold-0001","source_attribution_correct":true}
```

For an unsupported candidate set `supported` to false and `matched_gold_id` to null. Gold memories must be labelled from held-out source documents before inspecting model predictions. Judge whether the statement is genuinely supported, not whether it sounds plausible. The scorer is not a substitute for human labels.

Run the scorer on the same private machine. The exact command is in `benchmarks/extraction/README.md`.

## 6. Hardware record

Record phone model/variant, Android version, Termux version, CPU architecture, total/free storage, available RAM, model file SHA-256, llama.cpp version, context size, thread count, wall time, chunk throughput, device temperature if available, thermal throttling, battery drain and killed/time-out requests. The runner records a limited OS/RAM snapshot but cannot see reliable peak memory of the model server on all Android builds.

First run a small pilot of 5-10 non-sensitive documents to check whether the phone stays responsive. This pilot is not part of the held-out benchmark. If the phone overheats, is killed by Android or becomes unusable, stop and use a low-cost laptop/mini-PC with 8-16 GB RAM instead.

## Model selection caution

The LFM2.5 model card lists eight supported languages; it does not establish quality for Yoruba or every language used by ORBIT customers. Model size, published speed claims and valid JSON are not evidence of supported, accurate memories. The model is a candidate only; no production choice has been made. Check the current [LFM Open License](https://www.liquid.ai/lfm-license) before product adoption. Its current summary conditions free commercial use on annual company revenue below USD 10 million.
