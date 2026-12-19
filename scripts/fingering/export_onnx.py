"""Export the auto-fingering v2.9 PyTorch ensemble to ONNX for on-device inference.

Each checkpoint becomes one self-contained ONNX graph that already performs:
  * D4-mirror TTA (only for checkpoints trained with flip_hand_p > 0.25),
  * logit centering (mean over the CRF state axis),
  * the detached pairwise heads for voice (u -> v) and intra-chord pairs.

Inputs (all float32 unless noted, dynamic T / P):
  x[1,T,240]  pos[1,T]  midis[1,T] (int64)  t_sec[1,T]  dur_sec[1,T]
  slice_ids[1,T] (int64)  voice_u[P]  voice_v[P]  intra_u[Q]  intra_v[Q] (int64)
Outputs:
  logits[T,C] (C = 25 or 125, already TTA-averaged & centered)
  voice_pairs[P,25]  intra_pairs[Q,25]

Usage:
  python scripts/fingering/export_onnx.py \
      --model-dir models/local-service \
      --out-dir android/app/src/main/assets/models/fingering-v2
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import numpy as np
import torch
from torch import nn

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python" / "fingering_v2"))

from models.heads import compute_pair_rel_features  # noqa: E402
from predict_eval import load_any_checkpoint  # noqa: E402

BLACK_TABLE = [0.0, 1.0, 0.0, 1.0, 0.0, 0.0, 1.0, 0.0, 1.0, 0.0, 1.0, 0.0]


class ExportWrapper(nn.Module):
    def __init__(self, model: nn.Module, use_tta: bool):
        super().__init__()
        self.model = model
        self.use_tta = use_tta
        self.in_dim = int(getattr(model, "in_dim", 240))
        self.register_buffer("black_table", torch.tensor(BLACK_TABLE, dtype=torch.float32))

    def forward(
        self,
        x: torch.Tensor,
        pos: torch.Tensor,
        midis: torch.Tensor,
        t_sec: torch.Tensor,
        dur_sec: torch.Tensor,
        slice_ids: torch.Tensor,
        voice_u: torch.Tensor,
        voice_v: torch.Tensor,
        intra_u: torch.Tensor,
        intra_v: torch.Tensor,
    ):
        T = x.shape[1]
        xs = x[:, :, : self.in_dim]
        if self.use_tta:
            flipped = torch.cat([xs[:, :, :3], -xs[:, :, 3:4], xs[:, :, 4:]], dim=-1)
            xb = torch.cat([xs, flipped], dim=0)
            B = 2
        else:
            xb = xs
            B = 1
        pos_b = pos.expand(B, -1)
        mid_b = midis.expand(B, -1)
        t_b = t_sec.expand(B, -1)
        dur_b = dur_sec.expand(B, -1)
        slice_b = slice_ids.expand(B, -1)
        valid = torch.ones((B, T), dtype=torch.bool)
        h, lg = self.model(xb, pos_b, mid_b, t_b, slice_b, valid, dur_sec=dur_b)
        lg = lg - lg.mean(dim=-1, keepdim=True)
        if self.use_tta:
            h = 0.5 * (h[0] + h[1])
            lg = 0.5 * (lg[0] + lg[1])
        else:
            h = h[0]
            lg = lg[0]

        pos0 = pos[0]
        mid0 = midis[0]
        t0 = t_sec[0]
        dur0 = dur_sec[0]
        black = self.black_table[mid0 % 12]

        def pair_scores(u: torch.Tensor, v: torch.Tensor) -> torch.Tensor:
            hu = h.index_select(0, u)
            hv = h.index_select(0, v)
            rel = compute_pair_rel_features(
                pos0.index_select(0, u),
                pos0.index_select(0, v),
                mid0.index_select(0, u),
                mid0.index_select(0, v),
                t0.index_select(0, u),
                t0.index_select(0, v),
                black.index_select(0, u),
                black.index_select(0, v),
                dur_u=dur0.index_select(0, u),
            )
            return self.model.heads.score_pairs(hu, hv, rel)

        vp = pair_scores(voice_u, voice_v)
        ip = pair_scores(intra_u, intra_v)
        return lg, vp, ip


def _dummy_inputs(in_dim: int, t: int = 12):
    g = torch.Generator().manual_seed(7)
    x = torch.rand((1, t, 240), generator=g)
    x[:, :, 3] = 1.0
    pos = torch.linspace(-14.0, 10.0, steps=t).unsqueeze(0)
    midis = torch.tensor([[60, 62, 64, 65, 67, 69, 71, 72, 74, 76, 77, 79]], dtype=torch.long)
    t_sec = torch.linspace(0.0, 1.1, steps=t).unsqueeze(0)
    dur_sec = torch.full((1, t), 0.25)
    slice_ids = torch.tensor([[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]], dtype=torch.long)
    voice_u = torch.tensor([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10], dtype=torch.long)
    voice_v = torch.tensor([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], dtype=torch.long)
    intra_u = torch.tensor([0, 1], dtype=torch.long)
    intra_v = torch.tensor([2, 3], dtype=torch.long)
    return x, pos, midis, t_sec, dur_sec, slice_ids, voice_u, voice_v, intra_u, intra_v


def export_one(ckpt_path: Path, out_path: Path) -> dict:
    model, ckpt = load_any_checkpoint(ckpt_path, torch.device("cpu"))
    model.eval()
    cfg = ckpt.get("config", {})
    use_tta = float(cfg.get("flip_hand_p", 0.5)) > 0.25
    wrapper = ExportWrapper(model, use_tta)
    wrapper.eval()
    args = _dummy_inputs(int(getattr(model, "in_dim", 240)))
    input_names = [
        "x", "pos", "midis", "t_sec", "dur_sec", "slice_ids",
        "voice_u", "voice_v", "intra_u", "intra_v",
    ]
    dynamic_axes = {
        "x": {1: "T"}, "pos": {1: "T"}, "midis": {1: "T"}, "t_sec": {1: "T"},
        "dur_sec": {1: "T"}, "slice_ids": {1: "T"},
        "voice_u": {0: "P"}, "voice_v": {0: "P"},
        "intra_u": {0: "Q"}, "intra_v": {0: "Q"},
        "logits": {0: "T"}, "voice_pairs": {0: "P"}, "intra_pairs": {0: "Q"},
    }
    torch.onnx.export(
        wrapper,
        args,
        str(out_path),
        input_names=input_names,
        output_names=["logits", "voice_pairs", "intra_pairs"],
        dynamic_axes=dynamic_axes,
        opset_version=17,
        do_constant_folding=True,
        dynamo=False,
        training=torch.onnx.TrainingMode.EVAL,
    )
    return {

        "file": out_path.name,
        "source": ckpt_path.name,
        "in_dim": int(getattr(model, "in_dim", 240)),
        "out_dim": 125 if int(getattr(model, "crf_order", 1)) == 2 else 25,
        "use_tta": use_tta,
        "repr_dim": int(getattr(model, "repr_dim", getattr(model, "d_model", 0))),
        "temperature": float(ckpt.get("temperature", 1.0)),
        "bytes": out_path.stat().st_size,
    }


def main() -> None:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--model-dir", type=Path, default=ROOT / "models" / "local-service")
    cli.add_argument("--out-dir", type=Path, default=ROOT / "android" / "app" / "src" / "main" / "assets" / "models" / "fingering-v2")
    cli.add_argument("--only", default="", help="comma separated checkpoint file names")
    args = cli.parse_args()

    manifest = json.loads((args.model_dir / "manifest.json").read_text(encoding="utf-8"))
    args.out_dir.mkdir(parents=True, exist_ok=True)
    only = {s.strip() for s in args.only.split(",") if s.strip()}

    exported = []
    total = 0
    for entry in manifest["models"]:
        src = args.model_dir / entry["file"]
        if only and src.name not in only:
            continue
        out_name = src.stem + ".onnx"
        info = export_one(src, args.out_dir / out_name)
        info["weight"] = float(entry.get("weight", 1.0))
        info["temperature"] = float(entry.get("temperature", info["temperature"]))
        exported.append(info)
        total += info["bytes"]
        print(f"[export] {src.name} -> {out_name} ({info['bytes']/1e6:.2f} MB, TTA={info['use_tta']})")

    meta = {
        "version": manifest.get("version", "v2.9"),
        "format": "onnx-opset17",
        "use_tta": bool(manifest.get("use_tta", True)),
        "use_marginals": bool(manifest.get("use_marginals", True)),
        "structured_weights": manifest.get("structured_weights", {}),
        "models": exported,
    }
    (args.out_dir / "manifest.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    print(f"[export] done: {len(exported)} models, {total/1e6:.2f} MB total -> {args.out_dir}")


if __name__ == "__main__":
    main()
