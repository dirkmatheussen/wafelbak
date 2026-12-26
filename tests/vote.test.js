const test = require("node:test");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const path = require("node:path");

async function loadVote() {
  return import(pathToFileURL(path.join(__dirname, "../lib/vote.mjs")).href);
}

test("scoreBallots awards 3-2-1 and ranks by points", async () => {
  const { scoreBallots } = await loadVote();
  const contestants = [
    { id: 1, name: "Ada" },
    { id: 2, name: "Ben" },
    { id: 3, name: "Cis" },
  ];
  const ballots = [
    { firstId: 1, secondId: 2, thirdId: 3 },
    { firstId: 1, secondId: 3, thirdId: 2 },
    { firstId: 2, secondId: 1, thirdId: 3 },
  ];
  const ranked = scoreBallots(contestants, ballots);
  assert.equal(ranked[0].name, "Ada");
  assert.equal(ranked[0].points, 8);
  assert.equal(ranked[0].place, 1);
  assert.equal(ranked[1].name, "Ben");
  assert.equal(ranked[1].points, 6);
  assert.equal(ranked[2].name, "Cis");
  assert.equal(ranked[2].points, 4);
});

test("scoreBallots breaks ties with more first-place votes", async () => {
  const { scoreBallots } = await loadVote();
  const contestants = [
    { id: 1, name: "Ada" },
    { id: 2, name: "Ben" },
  ];
  const ballots = [
    { firstId: 1, secondId: 2, thirdId: null },
    { firstId: 2, secondId: 1, thirdId: null },
    { firstId: 1, secondId: 2, thirdId: null },
  ];
  const ranked = scoreBallots(contestants, ballots);
  assert.equal(ranked[0].name, "Ada");
  assert.equal(ranked[0].firsts, 2);
  assert.equal(ranked[1].name, "Ben");
});

test("validateBallot requires three distinct contestants when three exist", async () => {
  const { validateBallot } = await loadVote();
  const ids = [1, 2, 3, 4];
  assert.throws(
    () => validateBallot({ firstId: 1, secondId: 1, thirdId: 2 }, ids),
    /drie verschillende/i,
  );
  assert.deepEqual(validateBallot({ firstId: 4, secondId: 2, thirdId: 1 }, ids), {
    firstId: 4,
    secondId: 2,
    thirdId: 1,
  });
});

test("validateBallot accepts a shorter podium when fewer than three contestants", async () => {
  const { validateBallot } = await loadVote();
  assert.deepEqual(validateBallot({ firstId: 1, secondId: 2 }, [1, 2]), {
    firstId: 1,
    secondId: 2,
    thirdId: null,
  });
});

test("normalizeContestantNames trims, rejects empties and duplicates", async () => {
  const { normalizeContestantNames } = await loadVote();
  assert.deepEqual(normalizeContestantNames(["  Ada  ", "Ben"]), ["Ada", "Ben"]);
  assert.throws(() => normalizeContestantNames(["Ada", "ada"]), /uniek/i);
  assert.throws(() => normalizeContestantNames([" "]), /naam/i);
});
