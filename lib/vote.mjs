const NAME_MAX = 40;
const MAX_CONTESTANTS = 50;

export class VoteError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

export function podiumSize(contestantCount) {
  return Math.min(3, Math.max(0, contestantCount));
}

export function normalizeContestantNames(names) {
  if (!Array.isArray(names)) {
    throw new VoteError("Geef een lijst met deelnemersnamen.");
  }
  if (names.length > MAX_CONTESTANTS) {
    throw new VoteError(`Maximum ${MAX_CONTESTANTS} deelnemers.`);
  }
  const cleaned = [];
  const seen = new Set();
  for (const raw of names) {
    const name = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
    if (!name || name.length > NAME_MAX) {
      throw new VoteError("Vul voor elke deelnemer een naam in (maximaal 40 tekens).");
    }
    const key = name.toLocaleLowerCase("nl-BE");
    if (seen.has(key)) {
      throw new VoteError("Elke deelnemersnaam moet uniek zijn.");
    }
    seen.add(key);
    cleaned.push(name);
  }
  return cleaned;
}

function asId(value) {
  if (value == null || value === "") return null;
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) {
    throw new VoteError("Kies geldige deelnemers.");
  }
  return id;
}

export function validateBallot(picks, contestantIds) {
  const ids = new Set(contestantIds.map(Number));
  const needed = podiumSize(ids.size);
  if (needed < 1) {
    throw new VoteError("Er zijn nog geen deelnemers.");
  }
  const firstId = asId(picks?.firstId);
  const secondId = asId(picks?.secondId);
  const thirdId = asId(picks?.thirdId);
  const chosen = [firstId, secondId, thirdId].filter((id) => id != null);
  if (chosen.length !== needed) {
    throw new VoteError(
      needed === 3
        ? "Kies je top-3: eerste, tweede en derde plaats."
        : `Kies ${needed} verschillende deelnemer${needed === 1 ? "" : "s"}.`,
    );
  }
  if (new Set(chosen).size !== chosen.length) {
    throw new VoteError("Kies drie verschillende deelnemers.");
  }
  for (const id of chosen) {
    if (!ids.has(id)) {
      throw new VoteError("Kies geldige deelnemers.");
    }
  }
  return {
    firstId,
    secondId: needed >= 2 ? secondId : null,
    thirdId: needed >= 3 ? thirdId : null,
  };
}

export function scoreBallots(contestants, ballots) {
  const rows = contestants.map((contestant) => ({
    id: Number(contestant.id),
    name: contestant.name,
    points: 0,
    firsts: 0,
    seconds: 0,
    thirds: 0,
  }));
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const ballot of ballots) {
    const first = byId.get(Number(ballot.firstId));
    const second = ballot.secondId == null ? null : byId.get(Number(ballot.secondId));
    const third = ballot.thirdId == null ? null : byId.get(Number(ballot.thirdId));
    if (first) {
      first.points += 3;
      first.firsts += 1;
    }
    if (second) {
      second.points += 2;
      second.seconds += 1;
    }
    if (third) {
      third.points += 1;
      third.thirds += 1;
    }
  }
  rows.sort((left, right) => {
    if (right.points !== left.points) return right.points - left.points;
    if (right.firsts !== left.firsts) return right.firsts - left.firsts;
    if (right.seconds !== left.seconds) return right.seconds - left.seconds;
    return left.name.localeCompare(right.name, "nl-BE");
  });
  let place = 0;
  let previous = null;
  return rows.map((row, index) => {
    const tied =
      previous &&
      previous.points === row.points &&
      previous.firsts === row.firsts &&
      previous.seconds === row.seconds;
    if (!tied) place = index + 1;
    previous = row;
    return { ...row, place };
  });
}
