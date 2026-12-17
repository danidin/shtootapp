// Runs regesh, the text -> emoji model trained by regesh/train.py, on this
// device: messages never leave it, so encrypted ones work too.

// Below this probability no emoji is shown: better none than a wrong one.
const MIN_PROBABILITY = 0.4;

let model = null;
export const ready = fetch(new URL('./emoji-model.json', import.meta.url))
  .then(r => r.json())
  // A malformed model means no emojis, never a broken message list.
  .then(m => { if (Array.isArray(m.labels) && Array.isArray(m.bias) && m.weights) model = m; })
  .catch(() => {});

// Must match features() in regesh/train.py exactly.
function features(text) {
  text = text.toLowerCase();
  const feats = new Set();
  for (const word of text.split(/[^\p{L}\p{N}_]+/u)) {
    if (!word) continue;
    const padded = ` ${word} `;
    for (const n of [2, 3, 4]) {
      for (let i = 0; i + n <= padded.length; i++) feats.add(padded.slice(i, i + n));
    }
  }
  for (const mark of '?!') if (text.includes(mark)) feats.add(mark);
  return feats;
}

// Each emoji's score is its bias plus the weights of the text's letter
// sequences; softmax turns the scores into probabilities.
export function emojiProbabilities(text) {
  if (!model) return [];
  const scores = [...model.bias];
  for (const f of features(text)) {
    const w = model.weights[f];
    if (w) w.forEach((x, i) => { scores[i] += x; });
  }
  const max = Math.max(...scores);
  const exps = scores.map(s => Math.exp(s - max));
  const sum = exps.reduce((a, b) => a + b, 0);
  return model.labels
    .map((label, i) => ({ label, p: exps[i] / sum }))
    .sort((a, b) => b.p - a.p);
}

// The emoji for a message, or '' when the model isn't sure or says none ("-").
export function emojiFor(text) {
  const [best] = emojiProbabilities(text);
  return best && best.label !== '-' && best.p >= MIN_PROBABILITY ? best.label : '';
}
