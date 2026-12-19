"""Train a bidirectional LSTM with partially observed linear-chain CRF on CPU."""

import argparse
import struct
import zlib
from copy import deepcopy
from pathlib import Path

import numpy as np
import torch
from corpus import SOURCES, annotation_counts, corpus
from features import SEQUENCE_INPUTS as INPUTS
from features import encode as encode_notes
from features import reverse
from torch import nn
from torch.nn import functional as F

WIDTH = 96
WINDOW, BATCH, EPOCHS = 64, 64, 14
TEACHERS = (888, 1729, 666, 123)
STUDENT = 666
DISTILLATION_WEIGHT = 0.12
NOISE = 0.003


def encode(example):
    return encode_notes(example, keyboard=True)


def batches(examples):
    # Separate the two sides of each piece by at least one whole window.
    features = [np.zeros((WINDOW, INPUTS), np.float32)]
    targets = [np.zeros(WINDOW, np.int64)]
    for ex in examples:
        for item in (ex, reverse(ex)):
            x, y, _, _ = encode(item)
            features.append(np.pad(x, ((0, WINDOW), (0, 0))))
            targets.append(np.pad(y, (0, WINDOW)))
    return torch.from_numpy(np.concatenate(features)), torch.from_numpy(
        np.concatenate(targets)
    )


class Network(nn.Module):
    def __init__(self):
        super().__init__()
        self.lstm = nn.LSTM(INPUTS, WIDTH, batch_first=True, bidirectional=True)
        self.output = nn.Linear(WIDTH * 2, 25)

    def forward(self, x):
        states, _ = self.lstm(x)
        return self.output(F.dropout(states, 0.4, self.training))


def partial_loss(logits, y):
    """Negative log likelihood of the observed digits, summing over every completion."""
    obs = F.one_hot(y, num_classes=6)[:, :, 1:].to(logits.dtype)
    obs = torch.where((y == 0).unsqueeze(2), 1.0, NOISE + (1 - NOISE) * obs)
    # The normalizer and restricted normalizer are products of positive
    # 5x5 matrices. Pair neighbouring factors in a tree to parallelize over
    # time. Rescaling each intermediate matrix avoids overflow on long runs.
    scores = logits - logits.detach().amax(-1, keepdim=True)
    v = scores.exp().reshape(*scores.shape[:2], 5, 5)
    factors = torch.cat([v, v * obs.unsqueeze(-2)], 0)
    # The normal training window already has 64 steps. Pad a shorter phrase
    # to a complete product tree without introducing another transition.
    length = factors.shape[1]
    padded = 1 << max(1, (length - 1).bit_length())
    if padded > length:
        eye = torch.eye(5, dtype=logits.dtype, device=logits.device)
        factors = torch.cat(
            [factors, eye.expand(len(factors), padded - length, 5, 5)], 1
        )
    log_scale = logits.new_zeros(factors.shape[0])
    while factors.shape[1] > 1:
        factors = factors[:, ::2] @ factors[:, 1::2]
        scale = factors.sum((-2, -1))
        log_scale = log_scale + scale.log().sum(1)
        factors = factors / scale[..., None, None]
    total, observed = log_scale.chunk(2)
    return (total - observed).sum() / torch.count_nonzero(y).clamp_min(1)


def marginals(logits, anchors=None):
    """Reference sum-product pass, returning log probabilities in model order."""
    scores = logits.astype(float).reshape(-1, 5, 5)
    matrices = np.exp(scores - scores.max((1, 2), keepdims=True))
    if anchors is not None:
        for matrix, anchor in zip(matrices, anchors):
            if anchor:
                matrix[:, np.arange(5) != anchor - 1] *= NOISE
    prefix = np.ones((len(matrices) + 1, 5))
    suffix = np.ones_like(prefix)
    for i, m in enumerate(matrices):
        prefix[i + 1] = prefix[i] @ m
        prefix[i + 1] /= prefix[i + 1].sum()
        suffix[-i - 2] = matrices[-i - 1] @ suffix[-i - 1]
        suffix[-i - 2] /= suffix[-i - 2].sum()
    posterior = prefix[1:] * suffix[1:]
    return np.log(posterior / posterior.sum(1, keepdims=True))


@torch.no_grad()
def validation(model, dev):
    nll = hits = count = 0
    for x, y in dev:
        u = model(x)[0].numpy()
        q = marginals(u)
        known = y > 0
        nll -= q[known, y[known] - 1].sum()
        hits += int((q.argmax(1)[known] + 1 == y[known]).sum())
        count += int(known.sum())
    return float(nll / count), hits / count


@torch.no_grad()
def teacher_targets(x, teachers):
    """Fit a single small model to a committee's relative transition scores."""
    # The same padded sequences used for learning, without random perturbations.
    length = 4 * WINDOW
    windows = F.pad(x, (0, 0, 0, -len(x) % length)).view(-1, length, x.shape[-1])
    targets = []
    for part in windows.split(32):
        scores = sum(model(part) for model in teachers) / len(teachers)
        # A common offset cancels from the CRF likelihood at every step.
        targets.append(scores - scores.mean(-1, keepdim=True))
    return torch.cat(targets).flatten(0, 1)[: len(x)]


def train(x, y, dev, seed, targets=None):
    torch.manual_seed(seed)
    model = Network()
    # Keep augmentation independent of how many parameters the model has.
    torch.manual_seed(seed)
    avg = deepcopy(model).eval()
    opt = torch.optim.AdamW(model.parameters(), lr=0.004, weight_decay=0.035)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(opt, EPOCHS, eta_min=0.0004)
    best = float("inf")
    state = None
    times = [2, 9, 11, 37, 39]
    for epoch in range(EPOCHS):
        # One random grid per epoch. Every labelled note occurs exactly once.
        offset = torch.randint(WINDOW, ()).item()
        start = torch.arange(offset, len(y) - WINDOW + 1, WINDOW)
        idx = start[:, None] + torch.arange(WINDOW)
        idx = idx[(y[idx] > 0).any(1)]
        for part in idx[torch.randperm(len(idx))].split(BATCH):
            data = x[part]
            # Both hands are already mirrored. Randomly invert the hand tag,
            # and perturb the tempo coherently across each window.
            data[:, :, 3] *= torch.where(torch.rand(len(part), 1) < 0.5, -1, 1)
            data[:, :, times] *= 0.65 + torch.rand(len(part), 1, 1) * 0.85
            logits = model(data)
            loss = partial_loss(logits, y[part])
            if targets is not None:
                centered = logits - logits.mean(-1, keepdim=True)
                loss += DISTILLATION_WEIGHT * F.mse_loss(centered, targets[part])
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2)
            opt.step()
            with torch.no_grad():
                for dest, src in zip(avg.parameters(), model.parameters()):
                    dest.lerp_(src, 0.03)
        scheduler.step()
        nll, match = validation(avg, dev)
        if nll < best:
            print(
                f"{seed} epoch {epoch + 1}: NLL {nll:.5f}, match {match:.2%}",
                flush=True,
            )
            best = nll
            state = deepcopy(avg.state_dict())
    if state is None:
        raise ValueError("No trained checkpoint")
    avg.load_state_dict(state)
    return avg


def matrices(model):
    """Row-major gate order in PyTorch is input, forget, cell, output."""
    for suffix in ("_l0", "_l0_reverse"):
        weights = tuple(
            getattr(model.lstm, "weight_" + k + suffix) for k in ("ih", "hh")
        )
        biases = tuple(getattr(model.lstm, "bias_" + k + suffix) for k in ("ih", "hh"))
        yield weights, biases
    yield (model.output.weight,), (model.output.bias,)


@torch.no_grad()
def export(model, path):
    # One quantization scale per output row. Leave biases as float32 and
    # update the reference model so validation covers the exact shipped data.
    buf = bytearray()
    for parts, bias in matrices(model):
        w = torch.cat(parts, 1)
        scale = w.abs().amax(1).clamp_min(1e-9) / 127
        q = (w / scale[:, None]).round().to(torch.int8)
        buf.extend(scale.numpy().astype("<f4").tobytes())
        buf.extend(sum(bias).numpy().astype("<f4").tobytes())
        buf.extend(q.numpy().tobytes())
        restored = q * scale[:, None]
        for part, values in zip(parts, restored.split([v.shape[1] for v in parts], 1)):
            part.copy_(values)
    header = struct.pack(
        "<4s5I",
        b"FCRF",
        1,
        INPUTS,
        WIDTH,
        model.output.out_features,
        zlib.crc32(buf),
    )
    path.write_bytes(header + buf)


@torch.no_grad()
def reference(model):
    notes = [
        [0, 4, 48],
        [0, 1, 52],
        [0, 1, 55],
        [1, 1, 59],
        [2, 2, 60],
        [3, 1, 58],
        [7, 1, 57],
        [8, 3, 64],
    ]
    for hand in ("LH", "RH"):
        x, _, _, order = encode(
            {"hand": hand, "notes": notes, "labels": [[0] * 8], "sec": 0.16}
        )
        u = model(torch.from_numpy(x)[None])[0].numpy()
        for lock in (0, 2):
            anchors = np.array([0, 0, 0, lock, 0, 0, 0, 0])[order]
            q = marginals(u, anchors)[order.argsort()]
            print(hand, lock, q[[0, 4, 7]].round(6).tolist())


def fit(train_set, validation_set, path, direct_seed=None):
    torch.set_num_threads(4)
    x, y = batches(train_set)
    dev = [(torch.from_numpy(x)[None], y) for x, y, _, _ in map(encode, validation_set)]
    if direct_seed is not None:
        model = train(x, y, dev, direct_seed)
    else:
        teachers = [train(x, y, dev, seed) for seed in TEACHERS]
        targets = teacher_targets(x, teachers)
        print("Training the student", flush=True)
        model = train(x, y, dev, STUDENT, targets)
    print("Before quantization", validation(model, dev))
    export(model, path)
    print("Quantized", validation(model, dev))
    reference(model)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("directory", type=Path)
    cli.add_argument(
        "--sources",
        nargs="+",
        choices=SOURCES,
        default=SOURCES,
        help="Training subsets only. Validation stays fixed.",
    )
    cli.add_argument(
        "--direct",
        action="store_true",
        help="Compare training sources without distillation",
    )
    cli.add_argument("--seed", type=int, help="Random seed for --direct (default 888)")
    cli.add_argument("--output", type=Path)
    cli.add_argument(
        "--summary",
        action="store_true",
        help="Count training labels by hand and attack type without fitting a model",
    )
    args = cli.parse_args()
    if args.seed is not None and not args.direct:
        cli.error("--seed only applies to --direct")
    if args.direct and args.seed is None:
        args.seed = TEACHERS[0]
    training, dev = corpus(args.directory, args.sources)
    if args.summary:
        for (hand, kind), count in sorted(annotation_counts(training).items()):
            print(hand, kind, count)
    else:
        fit(
            training,
            dev,
            args.output or args.directory / "sequence-v1.bin",
            direct_seed=args.seed,
        )
