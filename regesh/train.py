"""Train regesh, the text -> emoji model, and export it for peh.

    python3 -m venv .venv && .venv/bin/pip install scikit-learn   # once
    .venv/bin/python train.py

Reads data.tsv (text<TAB>emoji, "-" for no emoji), prints how well the model
does on sentences it hasn't seen, then trains on everything and writes
../peh/emoji-model.json, which peh/emoji.js runs on the phone.
"""
import csv
import json
import re
from pathlib import Path

from sklearn.feature_extraction import DictVectorizer
from sklearn.linear_model import LogisticRegression
from sklearn.model_selection import StratifiedKFold, cross_val_predict
from sklearn.pipeline import make_pipeline

HERE = Path(__file__).parent
OUT = HERE.parent / "peh" / "emoji-model.json"


def features(text):
    """The letter sequences in each word, plus ? and !.

    Must match features() in peh/emoji.js exactly. Letter sequences (not whole
    words) let "hahaha" match "haha", and Hebrew words match without their
    attached prefixes (ו, ה, ב...).
    """
    text = text.lower()
    feats = set()
    for word in re.split(r"[^\w]+", text):
        if not word:
            continue
        padded = f" {word} "
        for n in (2, 3, 4):
            for i in range(len(padded) - n + 1):
                feats.add(padded[i : i + n])
    for mark in "?!":
        if mark in text:
            feats.add(mark)
    return {f: 1 for f in feats}


def load():
    with open(HERE / "data.tsv", encoding="utf-8") as f:
        rows = list(csv.DictReader(f, delimiter="\t", quoting=csv.QUOTE_NONE))
    return [features(r["text"]) for r in rows], [r["emoji"] for r in rows]


def model():
    # Logistic regression: one weight per (letter sequence, emoji). A sentence's
    # score for an emoji is the sum of its sequences' weights; softmax turns the
    # scores into probabilities.
    return make_pipeline(DictVectorizer(), LogisticRegression(alpha=0.1, max_iter=2000))


def main():
    X, y = load()

    # Honest score: each sentence is predicted by a model trained without it.
    pred = cross_val_predict(model(), X, y, cv=StratifiedKFold(5, shuffle=True, random_state=0))
    right = sum(p == t for p, t in zip(pred, y))
    print(f"{len(y)} sentences, {len(set(y))} labels")
    print(f"accuracy on unseen sentences: {right / len(y):.0%}")
    print("some mistakes (text: expected -> got):")
    texts = [r for r in csv.DictReader(open(HERE / "data.tsv", encoding="utf-8"), delimiter="\t", quoting=csv.QUOTE_NONE)]
    for r, p in [(r, p) for r, p in zip(texts, pred) if p != r["emoji"]][:10]:
        print(f"  {r['text']}: {r['emoji']} -> {p}")

    # Final model: trained on everything, exported as plain numbers.
    pipe = model().fit(X, y)
    vec, clf = pipe.named_steps["dictvectorizer"], pipe.named_steps["logisticregression"]
    weights = {}
    for name, column in zip(vec.feature_names_, clf.coef_.T):
        if max(abs(column)) >= 0.01:
            weights[name] = [round(float(w), 3) for w in column]
    OUT.write_text(json.dumps({
        "labels": list(clf.classes_),
        "bias": [round(float(b), 3) for b in clf.intercept_],
        "weights": weights,
    }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    print(f"wrote {OUT.relative_to(HERE.parent)}: {len(weights)} letter sequences, {OUT.stat().st_size // 1024} KB")


if __name__ == "__main__":
    main()
