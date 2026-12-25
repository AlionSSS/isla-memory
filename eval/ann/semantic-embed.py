"""Encode the evaluator's stdin JSON with local ONNX files. No network or model code."""

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


HASHES = {
    "model_quantized.onnx": "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193",
    "tokenizer.json": "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39",
}


def encode(directory: Path, texts: list[str]) -> list[list[float]]:
    for name, expected in HASHES.items():
        with (directory / name).open("rb") as asset:
            if hashlib.file_digest(asset, "sha256").hexdigest() != expected:
                raise ValueError(f"Unexpected SHA-256 for {name}")
    tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
    tokenizer.enable_truncation(max_length=128)
    tokenizer.enable_padding(pad_id=1, pad_token="<pad>")
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    session = ort.InferenceSession(
        str(directory / "model_quantized.onnx"),
        sess_options=options,
        providers=["CPUExecutionProvider"],
    )
    output: list[list[float]] = []
    for start in range(0, len(texts), 16):
        batch = tokenizer.encode_batch(texts[start : start + 16])
        mask = np.array([item.attention_mask for item in batch], dtype=np.int64)
        inputs = {
            "input_ids": np.array([item.ids for item in batch], dtype=np.int64),
            "attention_mask": mask,
            "token_type_ids": np.array([item.type_ids for item in batch], dtype=np.int64),
        }
        (hidden,) = session.run(
            ["last_hidden_state"], {item.name: inputs[item.name] for item in session.get_inputs()}
        )
        pooled = (hidden * mask[:, :, None]).sum(axis=1) / mask.sum(axis=1, keepdims=True)
        output.extend(pooled.tolist())
    return output


if __name__ == "__main__":
    json.dump(encode(Path(sys.argv[1]), json.load(sys.stdin)), sys.stdout, allow_nan=False)
