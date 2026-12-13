"""Train the optional local TCN on CPU and export folded float32 weights."""

import argparse
import itertools
import json
import struct
import zlib
from copy import deepcopy
from pathlib import Path

import numpy as np
import torch
from torch import nn

# Match INPUTS, WIDTH, and DILATIONS in src/prior/temporal.ts.
INPUTS, WIDTH, DILATIONS = 52, 48, (1, 2, 4, 8)
BATCH, WINDOW, EPOCHS = 64, 64, 27
DROPOUT, WEAK_WEIGHT = 0.25, 0.2


def encode(ex):
    """Order simultaneous attacks thumb to pinky in either hand."""
    hand = 1 if ex["hand"] == "RH" else -1
    data = np.array(ex["notes"])
    idx = np.lexsort((data[:, 2] * hand, data[:, 0]))
    notes = data[idx]
    n = len(notes)
    t = (notes[:, 0] - notes[0, 0]) * ex["sec"]
    p = notes[:, 2] * hand
    dur = np.maximum(0.1, notes[:, 1] * ex["sec"])
    black = np.isin(notes[:, 2] % 12, [1, 3, 6, 8, 10])
    x = np.zeros((len(t), INPUTS), np.float32)
    x[:, 0] = 1
    x[:, 1] = black
    x[:, 2] = np.minimum(1, dur)
    x[:, 3] = hand
    i = np.arange(n)
    first = np.searchsorted(t, t, "left")
    last = np.searchsorted(t, t, "right") - 1
    x[:, 4] = (i - first) / 4
    x[:, 5] = (last - i) / 4
    x[:, 6] = np.minimum(1, (p - p[first]) / 12)
    x[:, 7] = np.minimum(1, (p[last] - p) / 12)
    for offset, direction in ((8, -1), (30, 1)):
        j = i + direction
        other = np.clip(j, 0, n - 1)
        dt = np.abs(t - t[other])
        delta = p[other] - p
        gap = dt - (dur[other] if direction < 0 else dur)
        sl = x[:, offset : offset + 22]
        sl[:, 0] = j == other
        sl[:, 1] = np.minimum(1, dt)
        sl[:, 2] = (dt == 0) & (j == other)
        sl[:, 3] = np.clip(gap, -0.5, 0.5)
        sl[:, 4] = np.clip(delta / 12, -1, 1)
        sl[:, 5] = np.sign(delta)
        sl[:, 6] = black[other]
        sl[i, 13 + np.clip(delta, -6, 6)] = 1
        sl[j != other] = 0
        window = p[np.clip(i[:, None] + direction * np.arange(1, 6)[None, :], 0, n - 1)]
        sl[:, 20] = np.clip((np.min(window, 1) - p) / 12, -1, 1)
        sl[:, 21] = np.clip((np.max(window, 1) - p) / 12, -1, 1)
    y = np.array(ex["labels"][0])[idx]
    w = np.array(ex.get("weak", ex["labels"][0]))[idx]
    return x, y, w, idx


def flatten(data):
    # Separate examples with zero padding longer than the one-sided receptive field.
    xx = []
    yy = []
    ww = []
    for ex in data:
        x, y, w, _ = encode(ex)
        xx.extend([x, np.zeros((16, INPUTS), np.float32)])
        yy.extend([y, np.zeros(16, int)])
        ww.extend([w, np.zeros(16, int)])
    return tuple(torch.from_numpy(np.concatenate(arr, axis=0)) for arr in [xx, yy, ww])


class Block(nn.Module):
    def __init__(self, d):
        super().__init__()
        self.conv = nn.Conv1d(WIDTH, WIDTH, 3, dilation=d, padding=d)
        self.bn = nn.BatchNorm1d(WIDTH)
        self.drop = nn.Dropout(DROPOUT)

    def forward(self, x):
        return x + self.drop(torch.relu(self.bn(self.conv(x))))


class Net(nn.Module):
    def __init__(self):
        super().__init__()
        self.proj = nn.Conv1d(INPUTS, WIDTH, 1)
        self.bn = nn.BatchNorm1d(WIDTH)
        self.blocks = nn.ModuleList(Block(d) for d in DILATIONS)
        self.head = nn.Conv1d(WIDTH, 5, 1)

    def forward(self, x):
        mask = x[:, :, 0:1].transpose(1, 2)
        x = torch.relu(self.bn(self.proj(x.transpose(1, 2)))) * mask
        for b in self.blocks:
            x = b(x) * mask
        return self.head(x).transpose(1, 2)


@torch.no_grad()
def validate(model, dev):
    model.eval()
    nll = 0
    hits = 0
    total = 0
    for item in dev:
        x, y, _, _ = encode(item)
        known = y > 0
        q = model(torch.from_numpy(x)[None])[0].log_softmax(1).numpy()
        hits += (np.argmax(q, axis=1)[known] + 1 == y[known]).sum()
        total += known.sum()
        nll -= float(q[known, y[known] - 1].sum())
    return nll / total, hits / total


@torch.no_grad()
def export(model, path):
    model.eval()

    def merge(conv, bn):
        scale = bn.weight / torch.sqrt(bn.running_var + bn.eps)
        b = bn.bias + (conv.bias - bn.running_mean) * scale
        return [(conv.weight * scale[:, None, None]).transpose(1, 2), b]

    weights = merge(model.proj, model.bn)
    for block in model.blocks:
        weights.extend(merge(block.conv, block.bn))
    weights.extend([model.head.weight, model.head.bias])
    payload = (
        np.concatenate([v.detach().numpy().flatten() for v in weights])
        .astype("<f4")
        .tobytes()
    )
    path.write_bytes(
        b"FTCN" + struct.pack("<III", 1, WIDTH, zlib.crc32(payload)) + payload
    )


@torch.no_grad()
def print_reference(model):
    """Independent log probabilities for the TS inference test after retraining."""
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
            {"notes": notes, "hand": hand, "labels": [[0] * len(notes)], "sec": 0.16}
        )
        log_probs = model(torch.from_numpy(x)[None])[0].log_softmax(1).numpy()
        print(hand, log_probs[order.argsort()][[0, 4]].astype(float).round(5).tolist())


def train(directory):
    torch.set_num_threads(4)
    torch.manual_seed(123)
    data = json.loads((directory / "with-weak.json").read_text())
    train = [e for e in data if e["cat"] == "train"]
    dev = [e for e in data if e["cat"] == "dev"]
    for e in list(train):
        # reverse simultaneous attacks together, avoiding conflicts by clipping to the next onset
        t0 = max(n[0] for n in e["notes"])
        times = sorted({t0 - n[0] for n in e["notes"]})
        limit = {a: b - a for a, b in itertools.pairwise(times)}
        ns = [[t0 - t, min(d, limit.get(t0 - t, d)), p] for t, d, p in e["notes"]]
        train.append({**e, "notes": ns})
    X, Y, L = flatten(train)
    print(f"Examples after time reversal: {len(train)}, validation: {len(dev)}")
    net = Net()
    opt = torch.optim.AdamW(net.parameters(), lr=0.004, weight_decay=0.03)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, EPOCHS, eta_min=0.0003)
    n = len(Y)
    state = None
    best = float("inf")
    for epoch in range(EPOCHS):
        net.train()
        batches = (n // (BATCH * WINDOW)) + 1
        order = torch.randperm(batches * BATCH) * WINDOW + torch.randint(
            0, WINDOW, (batches * BATCH,)
        )
        for base in order.reshape(batches, BATCH):
            idx = (base[:, None] + torch.arange(WINDOW)) % n
            source = Y[idx]
            target = torch.where(source > 0, source, L[idx])
            x = X[idx]
            # Pitch direction is already normalized. Randomize the hand sign.
            x[:, :, 3] *= 2 * torch.randint(0, 2, (BATCH, 1)) - 1
            # Scale all time features together to preserve simultaneous attacks.
            rate = 0.6 + 0.9 * torch.rand((BATCH, 1, 1))
            x[:, :, [2, 9, 11, 31, 33]] *= rate
            out = net(x)
            losses = nn.functional.cross_entropy(
                out.reshape(-1, 5),
                target.flatten() - 1,
                ignore_index=-1,
                reduction="none",
                label_smoothing=0.035,
            )
            weights = torch.where(source > 0, 1.0, WEAK_WEIGHT).flatten()
            loss = (losses * weights).sum() / weights.sum().clamp(min=1.0)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(net.parameters(), 2)
            opt.step()
        sched.step()
        nll, match = validate(net, dev)
        if nll < best:
            best = nll
            state = deepcopy(net.state_dict())
            print(
                f"Epoch {epoch + 1}, validation NLL {nll:.5f}, match {match:.1%}",
                flush=True,
            )
    if state is None:
        raise ValueError("No checkpoint passed validation")
    net.load_state_dict(state)
    export(net, directory / "temporal-v1.bin")
    print_reference(net)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument(
        "directory",
        type=Path,
        help="Read with-weak.json and write temporal-v1.bin here",
    )
    train(cli.parse_args().directory)
