// A faster drop-in for makefun-diff 1.0.0: run({ old, new }) returns exactly
// makefun-diff's patch string for the two texts.
//
// Lines are cut after every "\n" (the only separator; a "\r" belongs to its
// line) and a last line with no "\n" is a line too; two lines are equal only
// when they are the same code units, newline or its absence included. The
// edit script keeps the common prefix of lines, then the common suffix of
// the lines left, and between them runs Myers's greedy search: on each
// diagonal the path reaching furthest into the old text wins, a deletion
// wins a tie against an insertion, no move passes either text's end, no
// edge diagonal is pruned, and every run of equal lines is followed as far
// as it goes. The patch lists a header line, then hunks of up to 3 kept
// lines of context around each run of changes (deletions before insertions,
// runs at most 6 kept lines apart sharing a hunk), with "%" after a line
// that ends its text with no newline.
//
// Speed comes from representation, not from a different script: lines are
// interned to integer ids once (so the search compares ints, not strings),
// the search keeps its frontier in typed arrays and records each level's
// frontier for a backtracking reconstruction instead of linked path
// objects, and each diagonal remembers the last snake it followed so a
// repeated snake is answered in O(1).

const KEEP = 0;
const DEL = 1;
const INS = 2;
const CONTEXT = 3;

/** Line start offsets of a text: starts[i]..starts[i + 1] is line i, its "\n" included when it has one. */
function lineStarts(text) {
  const starts = [];
  const len = text.length;
  let pos = 0;
  while (pos < len) {
    starts.push(pos);
    const nl = text.indexOf('\n', pos);
    if (nl === -1) break;
    pos = nl + 1;
  }
  starts.push(len);
  return Int32Array.from(starts);
}

/** The number of lines of a text, by the same cutting rule. */
function lineCount(text) {
  let count = 0;
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    count++;
    const nl = text.indexOf('\n', pos);
    if (nl === -1) break;
    pos = nl + 1;
  }
  return count;
}

/** Intern every line of a text to an integer id shared with the other text. */
function internLines(text, starts, map) {
  const n = starts.length - 1;
  const ids = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const line = text.slice(starts[i], starts[i + 1]);
    let id = map.get(line);
    if (id === undefined) {
      id = map.size;
      map.set(line, id);
    }
    ids[i] = id;
  }
  return ids;
}

/**
 * The length of a common subsequence of the two middles, built from
 * anchors: lines occurring exactly once in each middle, chained by a
 * longest increasing subsequence of their new positions, with a greedy
 * earliest match filling each gap between anchors. Any common
 * subsequence bounds the edit distance above by N + M - 2L, which the
 * search uses as its band (see middleSegments); the anchors keep that
 * bound tight even where blocks of lines moved.
 */
function anchorCommon(aIds, a0, N, bIds, b0, M, idCount) {
  const cntA = new Int32Array(idCount);
  const cntB = new Int32Array(idCount);
  const posB1 = new Int32Array(idCount);
  for (let i = 0; i < N; i++) cntA[aIds[a0 + i]]++;
  for (let j = 0; j < M; j++) {
    const id = bIds[b0 + j];
    cntB[id]++;
    posB1[id] = j;
  }
  const pairI = [];
  const pairJ = [];
  for (let i = 0; i < N; i++) {
    const id = aIds[a0 + i];
    if (cntA[id] === 1 && cntB[id] === 1) {
      pairI.push(i);
      pairJ.push(posB1[id]);
    }
  }
  // Longest strictly increasing subsequence of pairJ, with its chain.
  const tailsVal = [];
  const tailsIdx = [];
  const prev = new Int32Array(pairJ.length).fill(-1);
  for (let p = 0; p < pairJ.length; p++) {
    const x = pairJ[p];
    let lo = 0;
    let hi = tailsVal.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tailsVal[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    if (lo === tailsVal.length) {
      tailsVal.push(x);
      tailsIdx.push(p);
    } else {
      tailsVal[lo] = x;
      tailsIdx[lo] = p;
    }
    prev[p] = lo > 0 ? tailsIdx[lo - 1] : -1;
  }
  const anchors = [];
  if (tailsIdx.length > 0) {
    let p = tailsIdx[tailsIdx.length - 1];
    while (p !== -1) {
      anchors.push(pairI[p], pairJ[p]);
      p = prev[p];
    }
    // Collected backwards; walk it forwards below by index from the end.
  }
  let L = anchors.length / 2;
  // Greedy earliest matches inside one gap (i0..i1) x (j0..j1).
  const gapMatch = (i0, i1, j0, j1) => {
    let c = 0;
    let posB = j0 - 1;
    if ((i1 - i0) * (j1 - j0) <= 256) {
      for (let i = i0; i < i1; i++) {
        const id = aIds[a0 + i];
        for (let j = posB + 1; j < j1; j++) {
          if (bIds[b0 + j] === id) {
            posB = j;
            c++;
            break;
          }
        }
      }
      return c;
    }
    const pos = new Map();
    for (let j = j0; j < j1; j++) {
      const id = bIds[b0 + j];
      let arr = pos.get(id);
      if (arr === undefined) {
        arr = [];
        pos.set(id, arr);
      }
      arr.push(j);
    }
    const ptr = new Map();
    for (let i = i0; i < i1; i++) {
      const id = aIds[a0 + i];
      const arr = pos.get(id);
      if (arr === undefined) continue;
      let p = ptr.get(id) || 0;
      while (p < arr.length && arr[p] <= posB) p++;
      if (p < arr.length) {
        posB = arr[p];
        c++;
        p++;
      }
      ptr.set(id, p);
    }
    return c;
  };
  let pi = -1;
  let pj = -1;
  for (let a = anchors.length - 2; a >= 0; a -= 2) {
    L += gapMatch(pi + 1, anchors[a], pj + 1, anchors[a + 1]);
    pi = anchors[a];
    pj = anchors[a + 1];
  }
  L += gapMatch(pi + 1, N, pj + 1, M);
  return L;
}

/**
 * The middle edit script of aIds[a0..a0+N) into bIds[b0..b0+M) as flat
 * [kind, count, ...] segments, by the greedy Myers rule in the header.
 *
 * Only diagonals that can still reach the target diagonal within the
 * distance bound Dmax are computed: a cell (d, k) on a shortest script
 * satisfies d + |k - targetK| <= D <= Dmax, and its two predecessors
 * satisfy the same bound at d - 1, so every computed frontier value is
 * the full search's value and the script is unchanged.
 */
function middleSegments(aIds, a0, N, bIds, b0, M, idCount) {
  const segments = [];
  if (N === 0) {
    if (M > 0) segments.push(INS, M);
    return segments;
  }
  if (M === 0) {
    segments.push(DEL, N);
    return segments;
  }
  const targetK = N - M;
  const Dmax = N + M - 2 * anchorCommon(aIds, a0, N, bIds, b0, M, idCount);
  // Per diagonal in the band, the last snake followed: [snakeStart,
  // snakeEnd] in old coordinates. A query starting inside that span ends
  // at snakeEnd, since the span is equal in both texts and stops for the
  // same reason.
  const snakeOff = Dmax - targetK;
  const snakeStart = new Int32Array(2 * Dmax + 1);
  const snakeEnd = new Int32Array(2 * Dmax + 1).fill(-1);
  const rowsData = [];
  const rowsLo = [];
  let D = -1;

  // d = 0: the snake from the first lines.
  {
    let x = 0;
    while (x < N && x < M && aIds[a0 + x] === bIds[b0 + x]) x++;
    snakeStart[snakeOff] = 0;
    snakeEnd[snakeOff] = x;
    const row0 = new Int32Array(1);
    row0[0] = x;
    rowsData.push(row0);
    rowsLo.push(0);
    if (x === N && targetK === 0) D = 0;
  }

  for (let d = 1; D < 0 && d <= Dmax; d++) {
    const prev = rowsData[d - 1];
    const prevLo = rowsLo[d - 1];
    const prevLen = prev.length;
    let kLo = targetK - (Dmax - d);
    if (kLo < -d) kLo = -d;
    let kHi = targetK + (Dmax - d);
    if (kHi > d) kHi = d;
    if (((kLo + d) & 1) !== 0) kLo++;
    const iLo = (kLo + d) >> 1;
    const iHi = (kHi + d) >> 1;
    const width = iHi - iLo + 1;
    const cur = new Int32Array(width);
    rowsData.push(cur);
    rowsLo.push(iLo);
    // Predecessor indices into prev for band cell j: the deletion
    // candidate extends diagonal k - 1, the insertion candidate k + 1.
    const offD = iLo - 1 - prevLo;
    const offI = iLo - prevLo;
    const jT = (targetK - kLo) >> 1;
    const hasT = ((targetK - kLo) & 1) === 0 && jT >= 0 && jT < width;
    for (let j = 0; j < width; j++) {
      const k = kLo + 2 * j;
      const di = j + offD;
      const ii = j + offI;
      const delX = di >= 0 && di < prevLen ? prev[di] : -1;
      const insX = ii >= 0 && ii < prevLen ? prev[ii] : -1;
      let xPre;
      if (delX >= 0 && insX >= 0 && delX < N && insX - k <= M) {
        // Both candidates reach: furthest into the old text wins, the
        // deletion wins a tie.
        xPre = delX + 1 >= insX ? delX + 1 : insX;
      } else {
        const canDel = delX >= 0 && delX < N;
        const canIns = insX >= 0 && insX - k - 1 < M;
        if (!canDel && !canIns) {
          cur[j] = -1;
          continue;
        }
        xPre = canDel && (!canIns || delX + 1 >= insX) ? delX + 1 : insX;
      }
      const ci = k + snakeOff;
      let x;
      if (xPre >= snakeStart[ci] && xPre <= snakeEnd[ci]) {
        x = snakeEnd[ci];
      } else {
        let xx = xPre;
        let y = xPre - k;
        while (xx < N && y < M && aIds[a0 + xx] === bIds[b0 + y]) {
          xx++;
          y++;
        }
        snakeStart[ci] = xPre;
        snakeEnd[ci] = xx;
        x = xx;
      }
      cur[j] = x;
    }
    // Only the target diagonal can reach both ends.
    if (hasT && cur[jT] === N) D = d;
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Backtrack: at each level the predecessor is recomputed from the stored
  // frontier by the same choice rule the forward search used. Segments are
  // collected in reverse order: this level's snake first, then its edit.
  const rev = [];
  let x = N;
  let k = targetK;
  for (let d = D; d >= 1; d--) {
    const prev = rowsData[d - 1];
    const prevLo = rowsLo[d - 1];
    const prevHi = prevLo + prev.length - 1;
    const i = (k + d) / 2;
    const delX = i - 1 >= prevLo && i - 1 <= prevHi ? prev[i - 1 - prevLo] : -1;
    const insX = i >= prevLo && i <= prevHi ? prev[i - prevLo] : -1;
    const canDel = delX >= 0 && delX < N;
    const canIns = insX >= 0 && insX - k - 1 < M;
    let xPre;
    let kind;
    let predX;
    let predK;
    if (canDel && (!canIns || delX + 1 >= insX)) {
      xPre = delX + 1;
      kind = DEL;
      predX = delX;
      predK = k - 1;
    } else {
      xPre = insX;
      kind = INS;
      predX = insX;
      predK = k + 1;
    }
    if (x > xPre) rev.push(KEEP, x - xPre);
    rev.push(kind, 1);
    x = predX;
    k = predK;
  }
  if (x > 0) rev.push(KEEP, x);
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    segments.push(rev[i], rev[i + 1]);
  }
  return segments;
}

/** makefun-diff 1.0.0's patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  if (oldText === newText) {
    const n = lineCount(oldText);
    return `makefun-diff/1 old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }

  const startsA = lineStarts(oldText);
  const startsB = lineStarts(newText);
  const n = startsA.length - 1;
  const m = startsB.length - 1;
  const map = new Map();
  let aIds = internLines(oldText, startsA, map);
  let bIds = internLines(newText, startsB, map);
  if (map.size <= 65535) {
    aIds = Uint16Array.from(aIds);
    bIds = Uint16Array.from(bIds);
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  const lim = n < m ? n : m;
  while (prefix < lim && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  const segments = [];
  if (prefix > 0) segments.push(KEEP, prefix);
  const mid = middleSegments(aIds, prefix, n - prefix - suffix, bIds, prefix, m - prefix - suffix, map.size);
  for (let i = 0; i < mid.length; i++) segments.push(mid[i]);
  if (suffix > 0) segments.push(KEEP, suffix);

  // The change runs: each a stretch of deletions and insertions between
  // two kept lines, at old line o and new line p.
  const chO = [];
  const chP = [];
  const chD = [];
  const chI = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  let open = -1;
  for (let s = 0; s < segments.length; s += 2) {
    const kind = segments[s];
    const count = segments[s + 1];
    if (kind === KEEP) {
      o += count;
      p += count;
      open = -1;
      continue;
    }
    if (open < 0) {
      open = chO.length;
      chO.push(o);
      chP.push(p);
      chD.push(0);
      chI.push(0);
    }
    if (kind === DEL) {
      chD[open] += count;
      o += count;
      deleted += count;
    } else {
      chI[open] += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hFirst = [];
  const hLast = [];
  for (let c = 0; c < chO.length; c++) {
    const h = hFirst.length - 1;
    if (h >= 0 && chO[c] - (chO[hLast[h]] + chD[hLast[h]]) <= 2 * CONTEXT) {
      hLast[h] = c;
    } else {
      hFirst.push(c);
      hLast.push(c);
    }
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hFirst.length} deleted=${deleted} inserted=${inserted}\n`];
  const pushLine = (op, text, starts, idx) => {
    const s = starts[idx];
    const e = starts[idx + 1];
    if (text.charCodeAt(e - 1) === 10) {
      out.push(op, text.slice(s, e));
    } else {
      out.push(op, text.slice(s, e), '\n%\n');
    }
  };
  for (let h = 0; h < hFirst.length; h++) {
    const first = hFirst[h];
    const last = hLast[h];
    const oldStart = Math.max(0, chO[first] - CONTEXT);
    const newStart = chP[first] - (chO[first] - oldStart);
    const after = Math.min(CONTEXT, n - (chO[last] + chD[last]));
    const oldEnd = chO[last] + chD[last] + after;
    const newEnd = chP[last] + chI[last] + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let c = first; c <= last; c++) {
      for (; at < chO[c]; at++) pushLine('=', oldText, startsA, at);
      for (let i = 0; i < chD[c]; i++) pushLine('-', oldText, startsA, chO[c] + i);
      for (let i = 0; i < chI[c]; i++) pushLine('+', newText, startsB, chP[c] + i);
      at = chO[c] + chD[c];
    }
    for (; at < oldEnd; at++) pushLine('=', oldText, startsA, at);
  }
  return out.join('');
}
