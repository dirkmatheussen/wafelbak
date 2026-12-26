import { sql, withTransaction } from "./db.mjs";
import {
  VoteError,
  normalizeContestantNames,
  scoreBallots,
  validateBallot,
} from "./vote.mjs";

const VOTE_COOKIE = "wafelbak_ballot";
const VOTE_SECONDS = 7 * 24 * 60 * 60;
const VOTE_LIMIT = 40;
const VOTE_WINDOW = 900;

function timestamp() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function asBool(value) {
  return value === true || value === "t" || value === "true";
}

async function loadState() {
  const row = (
    await sql("SELECT status, show_results FROM vote_state WHERE id = 1")
  )[0];
  return {
    status: row?.status || "draft",
    showResults: asBool(row?.show_results),
  };
}

async function loadContestants() {
  const rows = await sql(
    `SELECT id, name, sort_order
     FROM vote_contestants
     ORDER BY sort_order ASC, id ASC`,
  );
  return rows.map((row) => ({
    id: Number(row.id),
    name: row.name,
  }));
}

async function loadBallots() {
  const rows = await sql(
    "SELECT first_id, second_id, third_id FROM vote_ballots ORDER BY id ASC",
  );
  return rows.map((row) => ({
    firstId: Number(row.first_id),
    secondId: row.second_id == null ? null : Number(row.second_id),
    thirdId: row.third_id == null ? null : Number(row.third_id),
  }));
}

async function ballotCount() {
  return Number(
    (await sql("SELECT COUNT(*)::int AS total FROM vote_ballots"))[0].total,
  );
}

function publicContestants(contestants) {
  return contestants.map((contestant) => ({
    id: contestant.id,
    name: contestant.name,
  }));
}

async function currentResults() {
  const contestants = await loadContestants();
  const ballots = await loadBallots();
  return {
    ballotCount: ballots.length,
    results: scoreBallots(contestants, ballots),
  };
}

async function participantHasVoted(participantId) {
  if (!participantId) return false;
  const existing = await sql(
    "SELECT id FROM vote_ballots WHERE participant_id = $1",
    [participantId],
  );
  return existing.length > 0;
}

export async function handlePublicVoteGet(req, res, helpers) {
  const state = await loadState();
  const contestants = await loadContestants();
  const participant = await helpers.currentParticipant(req);
  const voted = await participantHasVoted(participant?.id);
  const payload = {
    status: state.status,
    open: state.status === "open",
    showResults: state.showResults,
    voted,
    signedIn: Boolean(participant),
    needsPassword: Boolean(participant?.password_hash),
    contestants: state.status === "open" ? publicContestants(contestants) : [],
    results: null,
  };
  if (state.status === "closed" && state.showResults) {
    payload.results = (await currentResults()).results;
  }
  helpers.json(res, 200, payload);
}

export async function handlePublicVotePost(req, res, helpers) {
  helpers.guardMutatingOrigin(req);
  await helpers.enforceRateLimit(
    `vote:ip:${helpers.clientIp(req)}`,
    VOTE_LIMIT,
    VOTE_WINDOW,
  );
  const state = await loadState();
  if (state.status !== "open") {
    throw new helpers.RequestError(403, "De stemming is nu niet open.");
  }
  const contestants = await loadContestants();
  const body = await helpers.readJson(req);
  let picks;
  try {
    picks = validateBallot(
      body,
      contestants.map((contestant) => contestant.id),
    );
  } catch (error) {
    if (error instanceof VoteError) {
      throw new helpers.RequestError(400, error.message);
    }
    throw error;
  }

  const participant = await resolveVoter(req, body, helpers);
  const token = helpers.newToken();
  const digest = helpers.tokenHash(token);

  await withTransaction(async (tx) => {
    const locked = (
      await tx.query("SELECT status FROM vote_state WHERE id = 1 FOR UPDATE")
    )[0];
    if (locked?.status !== "open") {
      throw new helpers.RequestError(403, "De stemming is nu niet open.");
    }
    const existing = await tx.query(
      "SELECT id FROM vote_ballots WHERE participant_id = $1",
      [participant.id],
    );
    if (existing.length > 0) {
      throw new helpers.RequestError(409, "Je hebt al gestemd met deze inschrijving.");
    }
    await tx.query(
      `INSERT INTO vote_ballots
         (voter_hash, participant_id, first_id, second_id, third_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [digest, participant.id, picks.firstId, picks.secondId, picks.thirdId, timestamp()],
    );
  });

  helpers.setVoteCookie(res, req, token);
  helpers.json(res, 200, { ok: true, voted: true });
}

async function resolveVoter(req, body, helpers) {
  const signedIn = await helpers.currentParticipant(req);
  if (signedIn) return signedIn;

  const email =
    typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email) {
    throw new helpers.RequestError(
      401,
      "Meld je aan of vul het e-mailadres van je inschrijving in.",
    );
  }
  const participant = (
    await sql(
      `SELECT id, email, nickname, password_hash
       FROM participants WHERE email = $1 ORDER BY id DESC LIMIT 1`,
      [email],
    )
  )[0];
  if (!participant) {
    throw new helpers.RequestError(
      401,
      "Schrijf je eerst in voor de wafelbak om te stemmen.",
    );
  }
  if (participant.password_hash) {
    throw new helpers.RequestError(
      401,
      "Meld je aan met je wachtwoord om te stemmen.",
    );
  }
  return participant;
}

async function requireVoteAdmin(req, helpers) {
  helpers.requireAdmin(req, await helpers.currentParticipant(req));
}

export async function handleAdminVoteGet(req, res, helpers) {
  await requireVoteAdmin(req, helpers);
  const state = await loadState();
  const contestants = await loadContestants();
  const tally = await currentResults();
  helpers.json(res, 200, {
    status: state.status,
    showResults: state.showResults,
    contestants,
    ballotCount: tally.ballotCount,
    results: tally.results,
  });
}

export async function handleAdminVoteContestants(req, res, helpers) {
  helpers.guardMutatingOrigin(req);
  await requireVoteAdmin(req, helpers);
  const state = await loadState();
  if (state.status === "open") {
    throw new helpers.RequestError(
      409,
      "Stop eerst de stemming om de deelnemerslijst te wijzigen.",
    );
  }
  if ((await ballotCount()) > 0) {
    throw new helpers.RequestError(
      409,
      "Wis eerst de uitgebrachte stemmen om de lijst te wijzigen.",
    );
  }
  let names;
  try {
    names = normalizeContestantNames((await helpers.readJson(req)).names);
  } catch (error) {
    if (error instanceof VoteError) {
      throw new helpers.RequestError(400, error.message);
    }
    throw error;
  }
  await withTransaction(async (tx) => {
    await tx.query("DELETE FROM vote_contestants");
    let order = 0;
    for (const name of names) {
      order += 1;
      await tx.query(
        `INSERT INTO vote_contestants (name, sort_order, created_at)
         VALUES ($1, $2, $3)`,
        [name, order, timestamp()],
      );
    }
    await tx.query(
      "UPDATE vote_state SET status = 'draft', show_results = FALSE, updated_at = $1 WHERE id = 1",
      [timestamp()],
    );
  });
  await handleAdminVoteGet(req, res, helpers);
}

export async function handleAdminVoteStart(req, res, helpers) {
  helpers.guardMutatingOrigin(req);
  await requireVoteAdmin(req, helpers);
  const contestants = await loadContestants();
  if (contestants.length < 3) {
    throw new helpers.RequestError(
      400,
      "Vul minstens drie deelnemers in voor een top-3-stemming.",
    );
  }
  const state = await loadState();
  if (state.status === "open") {
    await handleAdminVoteGet(req, res, helpers);
    return;
  }
  if (state.status === "closed") {
    throw new helpers.RequestError(
      409,
      "De stemming is gesloten. Start een nieuwe ronde om opnieuw te stemmen.",
    );
  }
  await sql(
    "UPDATE vote_state SET status = 'open', show_results = FALSE, updated_at = $1 WHERE id = 1",
    [timestamp()],
  );
  await handleAdminVoteGet(req, res, helpers);
}

export async function handleAdminVoteStop(req, res, helpers) {
  helpers.guardMutatingOrigin(req);
  await requireVoteAdmin(req, helpers);
  await sql(
    "UPDATE vote_state SET status = 'closed', updated_at = $1 WHERE id = 1",
    [timestamp()],
  );
  await handleAdminVoteGet(req, res, helpers);
}

export async function handleAdminVoteResults(req, res, helpers) {
  helpers.guardMutatingOrigin(req);
  await requireVoteAdmin(req, helpers);
  const body = await helpers.readJson(req);
  const show = body.show === true;
  await sql(
    "UPDATE vote_state SET show_results = $1, updated_at = $2 WHERE id = 1",
    [show, timestamp()],
  );
  await handleAdminVoteGet(req, res, helpers);
}

export async function handleAdminVoteReset(req, res, helpers) {
  helpers.guardMutatingOrigin(req);
  await requireVoteAdmin(req, helpers);
  await withTransaction(async (tx) => {
    await tx.query("DELETE FROM vote_ballots");
    await tx.query(
      "UPDATE vote_state SET status = 'draft', show_results = FALSE, updated_at = $1 WHERE id = 1",
      [timestamp()],
    );
  });
  await handleAdminVoteGet(req, res, helpers);
}

export function setVoteCookie(res, req, token, helpers) {
  const secure = helpers.useSecureCookie(req) ? "; Secure" : "";
  helpers.appendSetCookie(
    res,
    `${VOTE_COOKIE}=${encodeURIComponent(token)}; Max-Age=${VOTE_SECONDS}; Path=/; HttpOnly; SameSite=Lax${secure}`,
  );
}
