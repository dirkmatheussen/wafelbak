import {
  createHash,
  createHmac,
  pbkdf2,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { createReadStream, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import express from "express";
import { sql, withTransaction } from "./db.mjs";
import {
  handleAdminVoteContestants,
  handleAdminVoteGet,
  handleAdminVoteReset,
  handleAdminVoteResults,
  handleAdminVoteStart,
  handleAdminVoteStop,
  handlePublicVoteGet,
  handlePublicVotePost,
  setVoteCookie,
} from "./vote-api.mjs";

const pbkdf2Async = promisify(pbkdf2);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = path.join(ROOT, "public");
const COOKIE = "wafelbak_session";
const ADMIN_COOKIE = "wafelbak_admin";
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const MAX_SECONDS = 20;
const MAX_AUDIO_BYTES = 3 * 1024 * 1024;
const MAX_JSON_BYTES = 8192;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;
const PBKDF2_ROUNDS = 260000;
const MAX_PARTICIPANTS = 100;
const MAX_RECORDINGS_PER_PARTICIPANT = 3;
const REGISTER_LIMIT = 3;
const REGISTER_WINDOW = 3600;
const REGISTER_DAY_LIMIT = 6;
const REGISTER_DAY_WINDOW = 24 * 3600;
const LOGIN_LIMIT = 10;
const LOGIN_WINDOW = 900;
const ADMIN_UNLOCK_LIMIT = 5;
const ADMIN_UNLOCK_WINDOW = 900;
const ADMIN_SECRET_MIN = 8;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ARRIVAL_TIME = /(?:1[5-9]|2[0-3]):[0-5][0-9]/;
const AUTH_ERROR = "E-mailadres of wachtwoord is onjuist.";
const REGISTER_FULL = "Inschrijvingen zijn vol (maximum 100).";
const UPLOAD_LIMIT = "Je hebt al het maximum van 3 opnames gedeeld.";
const RATE_LIMIT_ERROR = "Te veel pogingen. Probeer later opnieuw.";
const DUMMY_PASSWORD_HASH =
  "pbkdf2_sha256$260000$00000000000000000000000000000000$" +
  "0000000000000000000000000000000000000000000000000000000000000000";
const ADMIN_EMAILS = new Set(["wispelberg@gmail.com"]);

export class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function timestamp() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function clientIp(req) {
  const forwarded = String(req.headers["x-forwarded-for"] || "");
  if (forwarded) {
    // Proxies append the real client at the end; the first entry is client-controlled.
    const parts = forwarded.split(",").map((part) => part.trim()).filter(Boolean);
    const candidate = parts.at(-1) || "unknown";
    return candidate.slice(0, 64);
  }
  return String(req.socket?.remoteAddress || "unknown").slice(0, 64);
}

function tokenHash(token) {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

async function hashPassword(password) {
  const salt = randomBytes(16);
  const digest = await pbkdf2Async(password, salt, PBKDF2_ROUNDS, 32, "sha256");
  return `pbkdf2_sha256$${PBKDF2_ROUNDS}$${salt.toString("hex")}$${digest.toString("hex")}`;
}

async function verifyPassword(password, stored) {
  try {
    const [algorithm, rounds, saltHex, digestHex] = String(stored).split("$", 4);
    if (algorithm !== "pbkdf2_sha256") return false;
    const salt = Buffer.from(saltHex, "hex");
    const expected = Buffer.from(digestHex, "hex");
    const actual = await pbkdf2Async(
      password,
      salt,
      Number(rounds),
      expected.length,
      "sha256",
    );
    return expected.length === actual.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function passwordField(data, { required }) {
  const password = typeof data.password === "string" ? data.password : "";
  if (!password) {
    if (required) {
      throw new RequestError(
        400,
        `Kies een wachtwoord van ${PASSWORD_MIN} tot ${PASSWORD_MAX} tekens.`,
      );
    }
    return null;
  }
  if (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw new RequestError(
      400,
      `Kies een wachtwoord van ${PASSWORD_MIN} tot ${PASSWORD_MAX} tekens.`,
    );
  }
  return password;
}

function hasPracticePassword(participant) {
  return Boolean(participant?.password_hash);
}

function requirePractice(participant) {
  if (!participant || !hasPracticePassword(participant)) {
    throw new RequestError(
      401,
      "Kies bij inschrijving een wachtwoord en roepnaam om te oefenen.",
    );
  }
  return participant;
}

function registrationFields(data) {
  if (!data || typeof data !== "object") {
    throw new RequestError(400, "Vul het inschrijfformulier in.");
  }
  const name =
    typeof data.name === "string" ? data.name.trim() : "";
  const email =
    typeof data.email === "string" ? data.email.trim() : "";
  const nickname =
    typeof data.nickname === "string" ? data.nickname.trim() : "";
  if (!name || name.length > 120) {
    throw new RequestError(
      400,
      "Vul een geldige naam in (maximaal 120 tekens).",
    );
  }
  if (!email || email.length > 254 || !EMAIL.test(email)) {
    throw new RequestError(400, "Geef een geldig e-mailadres.");
  }
  const password = passwordField(data, { required: false });
  const wantsPractice = password != null;
  if (wantsPractice) {
    if (!nickname || nickname.length > 40) {
      throw new RequestError(
        400,
        "Vul een geldige roepnaam in (maximaal 40 tekens).",
      );
    }
    if (data.consent !== true) {
      throw new RequestError(
        400,
        "Geef toestemming voor het delen van je opnames.",
      );
    }
  } else if (nickname.length > 40) {
    throw new RequestError(
      400,
      "Vul een geldige roepnaam in (maximaal 40 tekens).",
    );
  }
  const count = data.waffleCount;
  if (count != null && !(Number.isInteger(count) && count >= 0 && count <= 999)) {
    throw new RequestError(400, "Geef een aantal wafels tussen 0 en 999 op.");
  }
  const partySize = data.partySize;
  if (
    partySize != null &&
    !(Number.isInteger(partySize) && partySize >= 1 && partySize <= 999)
  ) {
    throw new RequestError(400, "Geef een aantal personen tussen 1 en 999 op.");
  }
  const arrivalTime = data.arrivalTime;
  if (
    arrivalTime != null &&
    !(typeof arrivalTime === "string" && ARRIVAL_TIME.test(arrivalTime))
  ) {
    throw new RequestError(400, "Kies een aankomstuur vanaf 15:00.");
  }
  return {
    name,
    email: email.toLowerCase(),
    nickname: wantsPractice ? nickname : nickname || "",
    password,
    wantsPractice,
    count,
    partySize,
    arrivalTime,
  };
}

function parseWavDuration(data) {
  if (data.length < 44) {
    throw new RequestError(
      415,
      `Dit is geen geldig geluidsfragment van maximaal ${MAX_SECONDS} seconden.`,
    );
  }
  const riff = data.toString("ascii", 0, 4);
  const wave = data.toString("ascii", 8, 12);
  const fmt = data.toString("ascii", 12, 16);
  if (riff !== "RIFF" || wave !== "WAVE" || fmt !== "fmt ") {
    throw new RequestError(
      415,
      `Dit is geen geldig geluidsfragment van maximaal ${MAX_SECONDS} seconden.`,
    );
  }
  const audioFormat = data.readUInt16LE(20);
  const channels = data.readUInt16LE(22);
  const sampleRate = data.readUInt32LE(24);
  const bitsPerSample = data.readUInt16LE(34);
  let offset = 12;
  let dataSize = null;
  while (offset + 8 <= data.length) {
    const chunkId = data.toString("ascii", offset, offset + 4);
    const chunkSize = data.readUInt32LE(offset + 4);
    if (chunkId === "data") {
      dataSize = chunkSize;
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  if (
    audioFormat !== 1 ||
    channels !== 1 ||
    bitsPerSample !== 16 ||
    sampleRate < 8000 ||
    sampleRate > 48000 ||
    dataSize == null ||
    dataSize <= 0 ||
    dataSize > sampleRate * 2 * MAX_SECONDS ||
    dataSize % 2 !== 0
  ) {
    throw new RequestError(
      415,
      `Dit is geen geldig geluidsfragment van maximaal ${MAX_SECONDS} seconden.`,
    );
  }
  return Math.round((dataSize / 2 / sampleRate) * 100) / 100;
}

function serializeRecording(item) {
  return {
    id: item.id,
    nickname: item.nickname,
    created_at: item.created_at,
    duration: Number(item.duration),
    own: Boolean(item.own),
  };
}

function useSecureCookie(req) {
  // Only mark cookies Secure on real HTTPS. A bare PORT value is not enough:
  // local http://127.0.0.1:$PORT must still store the session cookie.
  return (
    process.env.SECURE_COOKIE === "1" ||
    Boolean(req.secure) ||
    req.headers["x-forwarded-proto"] === "https"
  );
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const [rawKey, ...rest] = part.split("=");
    if (rawKey.trim() === name) {
      return decodeURIComponent(rest.join("=").trim());
    }
  }
  return null;
}

function appendSetCookie(res, value) {
  const previous = res.getHeader("Set-Cookie");
  if (!previous) {
    res.setHeader("Set-Cookie", value);
    return;
  }
  if (Array.isArray(previous)) {
    res.setHeader("Set-Cookie", [...previous, value]);
    return;
  }
  res.setHeader("Set-Cookie", [String(previous), value]);
}

function setSessionCookie(res, req, token) {
  const secure = useSecureCookie(req) ? "; Secure" : "";
  appendSetCookie(
    res,
    `${COOKIE}=${encodeURIComponent(token)}; Max-Age=${SESSION_SECONDS}; Path=/; HttpOnly; SameSite=Strict${secure}`,
  );
}

function clearSessionCookie(res, req) {
  const secure = useSecureCookie(req) ? "; Secure" : "";
  appendSetCookie(
    res,
    `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict${secure}`,
  );
  clearAdminCookie(res, req);
}

function setAdminCookie(res, req, ticket) {
  const secure = useSecureCookie(req) ? "; Secure" : "";
  appendSetCookie(
    res,
    `${ADMIN_COOKIE}=${encodeURIComponent(ticket)}; Max-Age=${SESSION_SECONDS}; Path=/; HttpOnly; SameSite=Strict${secure}`,
  );
}

function clearAdminCookie(res, req) {
  const secure = useSecureCookie(req) ? "; Secure" : "";
  appendSetCookie(
    res,
    `${ADMIN_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict${secure}`,
  );
}

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(body));
}

function declaredContentLength(req, limit) {
  const raw = req.headers["content-length"];
  if (raw == null) {
    // HTTP/2 and some hosts omit Content-Length; still enforce the cap while reading.
    return null;
  }
  const size = Number(raw);
  if (!Number.isInteger(size)) {
    throw new RequestError(400, "Ongeldige Content-Length.");
  }
  if (size <= 0) {
    throw new RequestError(400, "De aanvraag bevat geen gegevens.");
  }
  if (size > limit) {
    throw new RequestError(413, "Dit bestand is te groot.");
  }
  return size;
}

async function readRawBody(req, limit) {
  declaredContentLength(req, limit);

  // Some hosts pre-buffer the body (e.g. serverless adapters).
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > limit) {
      throw new RequestError(413, "Dit bestand is te groot.");
    }
    if (req.body.length === 0) {
      throw new RequestError(400, "De aanvraag bevat geen gegevens.");
    }
    return req.body;
  }
  if (typeof req.body === "string") {
    const buffered = Buffer.from(req.body);
    if (buffered.length > limit) {
      throw new RequestError(413, "Dit bestand is te groot.");
    }
    if (buffered.length === 0) {
      throw new RequestError(400, "De aanvraag bevat geen gegevens.");
    }
    return buffered;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      throw new RequestError(413, "Dit bestand is te groot.");
    }
    chunks.push(chunk);
  }
  if (total <= 0) {
    throw new RequestError(400, "De aanvraag bevat geen gegevens.");
  }
  return Buffer.concat(chunks, total);
}

async function readJson(req, limit = MAX_JSON_BYTES) {
  const raw = await readRawBody(req, limit);
  const type = String(req.headers["content-type"] || "");
  if (!type.includes("application/json")) {
    throw new RequestError(415, "Dit bestandstype wordt niet ondersteund.");
  }
  let data;
  try {
    data = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new RequestError(400, "De aanvraag is onleesbaar.");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new RequestError(400, "De aanvraag is onleesbaar.");
  }
  return data;
}

function guardMutatingOrigin(req) {
  if (
    ["POST", "PUT", "DELETE"].includes(req.method) &&
    req.headers["sec-fetch-site"] === "cross-site"
  ) {
    throw new RequestError(403, "Open eerst de Wafelbak-site.");
  }
}

async function hitRateLimit(tx, bucket, limit, windowSeconds) {
  const now = Math.floor(Date.now() / 1000);
  // Drop expired buckets so the table cannot grow forever from login:email:* keys.
  await tx.query(
    "DELETE FROM rate_limits WHERE window_start < $1",
    [
      now -
        Math.max(REGISTER_WINDOW, REGISTER_DAY_WINDOW, LOGIN_WINDOW) * 2,
    ],
  );
  const rows = await tx.query(
    "SELECT count, window_start FROM rate_limits WHERE bucket = $1 FOR UPDATE",
    [bucket],
  );
  const row = rows[0];
  if (!row || now - Number(row.window_start) >= windowSeconds) {
    await tx.query(
      `INSERT INTO rate_limits (bucket, count, window_start)
       VALUES ($1, 1, $2)
       ON CONFLICT (bucket) DO UPDATE
       SET count = 1, window_start = EXCLUDED.window_start`,
      [bucket, now],
    );
    return;
  }
  if (Number(row.count) >= limit) {
    throw new RequestError(429, RATE_LIMIT_ERROR);
  }
  await tx.query("UPDATE rate_limits SET count = count + 1 WHERE bucket = $1", [
    bucket,
  ]);
}

/** Commit rate-limit increments in their own transaction so later auth failures cannot roll them back. */
async function enforceRateLimit(bucket, limit, windowSeconds) {
  await withTransaction(async (tx) => {
    await hitRateLimit(tx, bucket, limit, windowSeconds);
  });
}

function isHoneypotTriggered(data) {
  const bait = data?.website;
  return typeof bait === "string" && bait.trim() !== "";
}

async function currentParticipant(req) {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const digest = tokenHash(token);
  const now = Math.floor(Date.now() / 1000);
  const primary = (
    await sql(
      `SELECT id, email, nickname, session, password_hash, TRUE AS primary_session
       FROM participants
       WHERE session = $1 AND expires_at > $2`,
      [digest, now],
    )
  )[0];
  if (primary) return primary;
  return (
    await sql(
      `SELECT p.id, p.email, p.nickname, s.session, p.password_hash,
              FALSE AS primary_session
       FROM login_sessions AS s JOIN participants AS p ON p.id = s.participant_id
       WHERE s.session = $1 AND s.expires_at > $2`,
      [digest, now],
    )
  )[0] || null;
}

function newToken() {
  return randomBytes(32).toString("base64url");
}

function adminSecret() {
  const secret = String(process.env.ADMIN_SECRET || "").trim();
  if (secret.length < ADMIN_SECRET_MIN) {
    return "";
  }
  return secret;
}

function secretsMatch(provided, expected) {
  const left = createHash("sha256").update(String(provided || ""), "utf8").digest();
  const right = createHash("sha256").update(String(expected || ""), "utf8").digest();
  return timingSafeEqual(left, right);
}

function isAdminEmail(participant) {
  const email = String(participant?.email || "")
    .trim()
    .toLowerCase();
  return ADMIN_EMAILS.has(email);
}

function adminTicket(participantId, secret) {
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = `${participantId}.${expires}`;
  const signature = createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");
  return `${payload}.${signature}`;
}

function verifyAdminTicket(ticket, participantId, secret) {
  if (!ticket || !secret) return false;
  const parts = String(ticket).split(".");
  if (parts.length !== 3) return false;
  const [rawId, rawExpires, signature] = parts;
  if (String(participantId) !== rawId) return false;
  const expires = Number(rawExpires);
  if (!Number.isInteger(expires) || expires < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const payload = `${rawId}.${rawExpires}`;
  const expected = createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");
  try {
    const left = Buffer.from(signature);
    const right = Buffer.from(expected);
    return left.length === right.length && timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function hasAdminAccess(req, participant) {
  if (!participant || !isAdminEmail(participant)) return false;
  const secret = adminSecret();
  if (!secret) return false;
  return verifyAdminTicket(
    readCookie(req, ADMIN_COOKIE),
    participant.id,
    secret,
  );
}

function requireAdmin(req, participant) {
  if (!hasAdminAccess(req, participant)) {
    throw new RequestError(403, "Geen toegang tot de inschrijvingen.");
  }
  return participant;
}

function sessionPayload(req, participant) {
  const practice = hasPracticePassword(participant);
  return {
    nickname: practice ? participant.nickname : null,
    practice,
    adminEligible: isAdminEmail(participant),
    admin: hasAdminAccess(req, participant),
  };
}

async function handleSession(req, res) {
  const participant = await currentParticipant(req);
  if (!participant) {
    json(res, 200, {
      nickname: null,
      practice: false,
      adminEligible: false,
      admin: false,
    });
    return;
  }
  json(res, 200, sessionPayload(req, participant));
}

async function handleAdminUnlock(req, res) {
  guardMutatingOrigin(req);
  const participant = await currentParticipant(req);
  if (!participant || !isAdminEmail(participant)) {
    throw new RequestError(403, "Geen toegang tot de inschrijvingen.");
  }
  // Rate-limit before comparing secrets so guessing cannot run unbounded.
  await enforceRateLimit(
    `admin-unlock:ip:${clientIp(req)}`,
    ADMIN_UNLOCK_LIMIT,
    ADMIN_UNLOCK_WINDOW,
  );
  await enforceRateLimit(
    `admin-unlock:user:${participant.id}`,
    ADMIN_UNLOCK_LIMIT,
    ADMIN_UNLOCK_WINDOW,
  );
  const secret = adminSecret();
  if (!secret) {
    throw new RequestError(503, "Admin-toegang is nog niet geconfigureerd.");
  }
  const body = await readJson(req);
  const provided = typeof body.secret === "string" ? body.secret : "";
  if (
    provided.length < ADMIN_SECRET_MIN ||
    provided.length > PASSWORD_MAX ||
    !secretsMatch(provided, secret)
  ) {
    throw new RequestError(403, "Ongeldige admin-code.");
  }
  setAdminCookie(res, req, adminTicket(participant.id, secret));
  json(res, 200, { ok: true, admin: true, adminEligible: true });
}

async function handleAdminRegistrations(req, res) {
  requireAdmin(req, await currentParticipant(req));
  const rows = await sql(
    `SELECT id, name, email, nickname, waffle_count, party_size, arrival_time,
            created_at, password_hash
     FROM participants
     ORDER BY created_at ASC, id ASC`,
  );
  json(res, 200, {
    items: rows.map((row) => ({
      id: Number(row.id),
      name: row.name,
      email: row.email,
      nickname: row.nickname || null,
      waffleCount: row.waffle_count == null ? null : Number(row.waffle_count),
      partySize: row.party_size == null ? null : Number(row.party_size),
      arrivalTime: row.arrival_time || null,
      createdAt: row.created_at,
      practice: Boolean(row.password_hash),
    })),
  });
}

async function handleAdminDeleteRegistration(req, res, registrationId) {
  guardMutatingOrigin(req);
  const admin = requireAdmin(req, await currentParticipant(req));
  if (!/^\d{1,18}$/.test(registrationId)) {
    throw new RequestError(404, "Deze inschrijving bestaat niet.");
  }
  const id = Number(registrationId);
  if (Number(admin.id) === id) {
    throw new RequestError(400, "Je kunt je eigen admin-inschrijving niet zo verwijderen.");
  }
  const deleted = await sql(
    "DELETE FROM participants WHERE id = $1 RETURNING id",
    [id],
  );
  if (deleted.length === 0) {
    throw new RequestError(404, "Deze inschrijving bestaat niet.");
  }
  json(res, 200, { ok: true });
}

async function handleRegister(req, res) {
  guardMutatingOrigin(req);
  const data = await readJson(req);
  const existing = await currentParticipant(req);
  // Practice sessions stay put. RSVP-only guests may still submit again to
  // add a password/roepnaam for oefenen, or refresh their RSVP details.
  if (existing && hasPracticePassword(existing)) {
    json(res, 200, { ok: true, ...sessionPayload(req, existing) });
    return;
  }

  const ip = clientIp(req);
  // Rate-limit before any PBKDF2 work so floods cannot burn the event loop.
  await enforceRateLimit(
    `register:ip:${ip}`,
    REGISTER_LIMIT,
    REGISTER_WINDOW,
  );
  await enforceRateLimit(
    `register:ip-day:${ip}`,
    REGISTER_DAY_LIMIT,
    REGISTER_DAY_WINDOW,
  );

  // Honeypot: same opaque success + decoy cookie, no account created.
  if (isHoneypotTriggered(data)) {
    setSessionCookie(res, req, newToken());
    json(res, 200, { ok: true, practice: false });
    return;
  }

  const fields = registrationFields(data);
  let sessionToken = null;
  let practice = false;

  await withTransaction(async (tx) => {
    const total = Number(
      (await tx.query("SELECT COUNT(*)::int AS total FROM participants"))[0]
        .total,
    );
    if (total >= MAX_PARTICIPANTS) {
      throw new RequestError(403, REGISTER_FULL);
    }
    const found = (
      await tx.query(
        `SELECT id, nickname, password_hash FROM participants
         WHERE email = $1 ORDER BY id DESC LIMIT 1`,
        [fields.email],
      )
    )[0];
    if (!found) {
      // Hash only when the guest opts into practice (password present).
      const passwordHash = fields.password
        ? await hashPassword(fields.password)
        : null;
      const token = newToken();
      const digest = tokenHash(token);
      await tx.query(
        `INSERT INTO participants
           (session, expires_at, name, email, nickname, password_hash,
            waffle_count, party_size, arrival_time, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          digest,
          Math.floor(Date.now() / 1000) + SESSION_SECONDS,
          fields.name,
          fields.email,
          fields.nickname,
          passwordHash,
          fields.count,
          fields.partySize,
          fields.arrivalTime,
          timestamp(),
        ],
      );
      sessionToken = token;
      practice = Boolean(passwordHash);
      return;
    }

    // Existing RSVP accounts may only change when this browser already holds
    // that participant's session. Email alone must never rotate the session
    // or set a password (account takeover).
    const ownsRsvp =
      existing &&
      !hasPracticePassword(existing) &&
      Number(existing.id) === Number(found.id);

    // RSVP-only guest later adds a password → upgrade to practice access.
    if (!found.password_hash && fields.password) {
      if (!ownsRsvp) {
        return;
      }
      const passwordHash = await hashPassword(fields.password);
      const token = newToken();
      const digest = tokenHash(token);
      await tx.query(
        `UPDATE participants
         SET name = $1, nickname = $2, password_hash = $3, session = $4,
             expires_at = $5, waffle_count = $6, party_size = $7,
             arrival_time = $8
         WHERE id = $9`,
        [
          fields.name,
          fields.nickname,
          passwordHash,
          digest,
          Math.floor(Date.now() / 1000) + SESSION_SECONDS,
          fields.count,
          fields.partySize,
          fields.arrivalTime,
          found.id,
        ],
      );
      sessionToken = token;
      practice = true;
      return;
    }

    // Same RSVP browser refreshes details; strangers get an opaque no-op.
    if (!found.password_hash && !fields.password) {
      if (!ownsRsvp) {
        return;
      }
      const token = newToken();
      const digest = tokenHash(token);
      await tx.query(
        `UPDATE participants
         SET name = $1, session = $2, expires_at = $3, waffle_count = $4,
             party_size = $5, arrival_time = $6
         WHERE id = $7`,
        [
          fields.name,
          digest,
          Math.floor(Date.now() / 1000) + SESSION_SECONDS,
          fields.count,
          fields.partySize,
          fields.arrivalTime,
          found.id,
        ],
      );
      sessionToken = token;
      practice = false;
      return;
    }

    // Existing practice account + correct password → silent login.
    if (
      found.password_hash &&
      fields.password &&
      (await verifyPassword(fields.password, found.password_hash))
    ) {
      const token = newToken();
      const digest = tokenHash(token);
      const now = Math.floor(Date.now() / 1000);
      await tx.query("DELETE FROM login_sessions WHERE expires_at <= $1", [now]);
      await tx.query(
        `INSERT INTO login_sessions (session, participant_id, expires_at)
         VALUES ($1, $2, $3)`,
        [digest, found.id, now + SESSION_SECONDS],
      );
      sessionToken = token;
      practice = true;
    }
  });

  // Always Set-Cookie so new vs existing emails look the same on the wire.
  setSessionCookie(res, req, sessionToken || newToken());
  json(res, 200, { ok: true, practice: sessionToken ? practice : false });
}

async function handleLogin(req, res) {
  guardMutatingOrigin(req);
  const body = await readJson(req);
  const email =
    typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (email.length > 254 || !EMAIL.test(email) || !password) {
    throw new RequestError(400, AUTH_ERROR);
  }

  // Commit attempt counters before password checks so 401 cannot undo them.
  await enforceRateLimit(
    `login:ip:${clientIp(req)}`,
    LOGIN_LIMIT,
    LOGIN_WINDOW,
  );
  await enforceRateLimit(
    `login:email:${email}`,
    LOGIN_LIMIT,
    LOGIN_WINDOW,
  );

  let nickname;
  let token;
  let adminEligible = false;
  await withTransaction(async (tx) => {
    const participant = (
      await tx.query(
        `SELECT id, email, nickname, password_hash FROM participants
         WHERE email = $1 ORDER BY id DESC LIMIT 1`,
        [email],
      )
    )[0];
    const stored = participant?.password_hash || DUMMY_PASSWORD_HASH;
    if (
      !(await verifyPassword(password, stored)) ||
      !participant ||
      !participant.password_hash
    ) {
      throw new RequestError(401, AUTH_ERROR);
    }
    const now = Math.floor(Date.now() / 1000);
    token = newToken();
    const digest = tokenHash(token);
    await tx.query("DELETE FROM login_sessions WHERE expires_at <= $1", [now]);
    await tx.query(
      `INSERT INTO login_sessions (session, participant_id, expires_at)
       VALUES ($1, $2, $3)`,
      [digest, participant.id, now + SESSION_SECONDS],
    );
    nickname = participant.nickname;
    adminEligible = isAdminEmail(participant);
  });

  setSessionCookie(res, req, token);
  clearAdminCookie(res, req);
  json(res, 200, { nickname, adminEligible, admin: false });
}

async function handleDeleteAccount(req, res) {
  guardMutatingOrigin(req);
  const participant = await currentParticipant(req);
  if (!participant) {
    throw new RequestError(401, "Schrijf je eerst in.");
  }
  await sql("DELETE FROM participants WHERE id = $1", [participant.id]);
  clearSessionCookie(res, req);
  json(res, 200, { ok: true });
}

async function handleRecordingsList(req, res) {
  const participant = requirePractice(await currentParticipant(req));
  const url = new URL(req.url, "http://localhost");
  let offset = url.searchParams.get("offset") || "0";
  if (!/^\d{1,7}$/.test(offset)) offset = "0";
  const items = await sql(
    `SELECT r.id, p.nickname, r.created_at, r.duration,
            (r.participant_id = $1 AND ($2 OR r.creator_session = $3)) AS own
     FROM recordings AS r JOIN participants AS p ON p.id = r.participant_id
     ORDER BY r.created_at DESC, r.id DESC LIMIT 25 OFFSET $4`,
    [
      participant.id,
      Boolean(participant.primary_session),
      participant.session,
      Number(offset),
    ],
  );
  json(res, 200, { items: items.map(serializeRecording) });
}

async function handleRecordingsCreate(req, res) {
  guardMutatingOrigin(req);
  const type = String(req.headers["content-type"] || "");
  if (!type.includes("audio/wav")) {
    throw new RequestError(415, "Dit bestandstype wordt niet ondersteund.");
  }
  const participant = requirePractice(await currentParticipant(req));
  const data = await readRawBody(req, MAX_AUDIO_BYTES);
  if (!data.length) {
    throw new RequestError(400, "De aanvraag bevat geen gegevens.");
  }
  const duration = parseWavDuration(data);
  const recordingId = randomBytes(16).toString("hex");

  await withTransaction(async (tx) => {
    await tx.query("SELECT id FROM participants WHERE id = $1 FOR UPDATE", [
      participant.id,
    ]);
    const owned = Number(
      (
        await tx.query(
          "SELECT COUNT(*)::int AS total FROM recordings WHERE participant_id = $1",
          [participant.id],
        )
      )[0].total,
    );
    if (owned >= MAX_RECORDINGS_PER_PARTICIPANT) {
      throw new RequestError(403, UPLOAD_LIMIT);
    }
    await tx.query(
      `INSERT INTO recordings
         (id, participant_id, created_at, duration, audio, creator_session)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        recordingId,
        participant.id,
        timestamp(),
        duration,
        data,
        participant.session,
      ],
    );
  });

  json(res, 201, { id: recordingId });
}

async function handleRecordingItem(req, res, recordingId) {
  if (!/^[a-f0-9]{32}$/.test(recordingId)) {
    throw new RequestError(404, "Deze pagina bestaat niet.");
  }
  if (req.method === "DELETE") {
    guardMutatingOrigin(req);
  }
  const participant = requirePractice(await currentParticipant(req));

  if (req.method === "DELETE") {
    const result = await withTransaction(async (tx) => {
      return tx.query(
        `DELETE FROM recordings
         WHERE id = $1 AND participant_id = $2
           AND ($3 OR creator_session = $4)
         RETURNING id`,
        [
          recordingId,
          participant.id,
          Boolean(participant.primary_session),
          participant.session,
        ],
      );
    });
    if (result.length === 0) {
      throw new RequestError(
        404,
        "Deze opname is niet beschikbaar om te verwijderen.",
      );
    }
    json(res, 200, {});
    return;
  }

  const row = (
    await sql("SELECT audio FROM recordings WHERE id = $1", [recordingId])
  )[0];
  if (!row) {
    throw new RequestError(404, "Deze opname bestaat niet meer.");
  }
  const audio = Buffer.isBuffer(row.audio)
    ? row.audio
    : Buffer.from(row.audio);
  // Safari/iOS media elements send Range requests. Advertising Accept-Ranges
  // without returning 206 + Content-Range makes playback show "Fout".
  const range = parseByteRange(req.headers.range, audio.length);
  res.setHeader("Content-Type", "audio/wav");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "private, no-store");
  if (range === "unsatisfiable") {
    res.statusCode = 416;
    res.setHeader("Content-Range", `bytes */${audio.length}`);
    res.end();
    return;
  }
  if (range) {
    const chunk = audio.subarray(range.start, range.end + 1);
    res.statusCode = 206;
    res.setHeader(
      "Content-Range",
      `bytes ${range.start}-${range.end}/${audio.length}`,
    );
    res.setHeader("Content-Length", String(chunk.length));
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(chunk);
    return;
  }
  res.statusCode = 200;
  res.setHeader("Content-Length", String(audio.length));
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(audio);
}

function parseByteRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(String(header).trim());
  if (!match) return null;
  let start = match[1] === "" ? null : Number(match[1]);
  let end = match[2] === "" ? null : Number(match[2]);
  if (start == null && end == null) return null;
  if (start == null) {
    const suffix = end;
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = Math.max(size - suffix, 0);
    end = size - 1;
  } else if (end == null) {
    end = size - 1;
  }
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < 0
  ) {
    return null;
  }
  if (start >= size) return "unsatisfiable";
  end = Math.min(end, size - 1);
  if (start > end) return "unsatisfiable";
  return { start, end };
}

function publicPath(urlPath) {
  const clean = decodeURIComponent(urlPath.split("?")[0]).replace(/^\/+/, "");
  if (!clean || clean === "index.html") {
    return path.join(PUBLIC, "index.html");
  }
  if (clean === "stemmen" || clean === "stemmen.html") {
    return path.join(PUBLIC, "stemmen.html");
  }
  if (clean === "prijs" || clean === "prijs.html") {
    return path.join(PUBLIC, "prijs.html");
  }
  const candidate = path.resolve(PUBLIC, clean);
  const allowed =
    candidate === path.join(PUBLIC, "index.html") ||
    candidate === path.join(PUBLIC, "stemmen.html") ||
    candidate === path.join(PUBLIC, "prijs.html") ||
    candidate === path.join(PUBLIC, "styles.css") ||
    candidate.startsWith(path.join(PUBLIC, "assets") + path.sep) ||
    candidate.startsWith(path.join(PUBLIC, "src") + path.sep);
  if (!allowed || !candidate.startsWith(PUBLIC + path.sep)) return null;
  return candidate;
}

function sendPublic(req, res, filePath) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    throw new RequestError(404, "Deze pagina bestaat niet.");
  }
  if (!stat.isFile()) {
    throw new RequestError(404, "Deze pagina bestaat niet.");
  }
  const ext = path.extname(filePath);
  const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".wav": "audio/wav",
    ".mp4": "video/mp4",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
  };
  res.setHeader("Content-Type", types[ext] || "application/octet-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Permissions-Policy", "microphone=(self)");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  // Safari/iOS media elements send Range requests. Advertising Accept-Ranges
  // without returning 206 + Content-Range makes playback show "Fout".
  res.setHeader("Accept-Ranges", "bytes");
  const range = parseByteRange(req.headers.range, stat.size);
  if (range === "unsatisfiable") {
    res.statusCode = 416;
    res.setHeader("Content-Range", `bytes */${stat.size}`);
    res.end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : stat.size - 1;
  res.statusCode = range ? 206 : 200;
  if (range) {
    res.setHeader("Content-Range", `bytes ${start}-${end}/${stat.size}`);
  }
  res.setHeader("Content-Length", String(end - start + 1));
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(filePath, { start, end }).pipe(res);
}

async function dispatchApi(req, res) {
  const url = new URL(req.url, "http://localhost");
  const pathname = url.pathname;

  try {
    if (pathname === "/api/session" && req.method === "GET") {
      await handleSession(req, res);
      return;
    }
    if (pathname === "/api/register" && req.method === "POST") {
      await handleRegister(req, res);
      return;
    }
    if (pathname === "/api/login" && req.method === "POST") {
      await handleLogin(req, res);
      return;
    }
    if (pathname === "/api/account" && req.method === "DELETE") {
      await handleDeleteAccount(req, res);
      return;
    }
    if (pathname === "/api/admin/unlock" && req.method === "POST") {
      await handleAdminUnlock(req, res);
      return;
    }
    if (pathname === "/api/admin/registrations" && req.method === "GET") {
      await handleAdminRegistrations(req, res);
      return;
    }
    const adminDelete = pathname.match(
      /^\/api\/admin\/registrations\/(\d{1,18})$/,
    );
    if (adminDelete && req.method === "DELETE") {
      await handleAdminDeleteRegistration(req, res, adminDelete[1]);
      return;
    }
    if (pathname === "/api/recordings" && req.method === "GET") {
      await handleRecordingsList(req, res);
      return;
    }
    if (pathname === "/api/recordings" && req.method === "POST") {
      await handleRecordingsCreate(req, res);
      return;
    }
    const match = pathname.match(/^\/api\/recordings\/([a-f0-9]{32})$/);
    if (match && ["GET", "HEAD", "DELETE"].includes(req.method)) {
      await handleRecordingItem(req, res, match[1]);
      return;
    }
    const voteHelpers = voteApiHelpers();
    if (pathname === "/api/vote" && req.method === "GET") {
      await handlePublicVoteGet(req, res, voteHelpers);
      return;
    }
    if (pathname === "/api/vote" && req.method === "POST") {
      await handlePublicVotePost(req, res, voteHelpers);
      return;
    }
    if (pathname === "/api/admin/vote" && req.method === "GET") {
      await handleAdminVoteGet(req, res, voteHelpers);
      return;
    }
    if (pathname === "/api/admin/vote/contestants" && req.method === "PUT") {
      await handleAdminVoteContestants(req, res, voteHelpers);
      return;
    }
    if (pathname === "/api/admin/vote/start" && req.method === "POST") {
      await handleAdminVoteStart(req, res, voteHelpers);
      return;
    }
    if (pathname === "/api/admin/vote/stop" && req.method === "POST") {
      await handleAdminVoteStop(req, res, voteHelpers);
      return;
    }
    if (pathname === "/api/admin/vote/results" && req.method === "POST") {
      await handleAdminVoteResults(req, res, voteHelpers);
      return;
    }
    if (pathname === "/api/admin/vote/reset" && req.method === "POST") {
      await handleAdminVoteReset(req, res, voteHelpers);
      return;
    }
    throw new RequestError(404, "Deze pagina bestaat niet.");
  } catch (error) {
    if (error instanceof RequestError) {
      json(res, error.status, { error: error.message });
      return;
    }
    console.error(error);
    json(res, 500, { error: "Er ging iets mis. Probeer opnieuw." });
  }
}

function voteApiHelpers() {
  return {
    RequestError,
    json,
    readJson,
    guardMutatingOrigin,
    currentParticipant,
    requireAdmin,
    readCookie,
    tokenHash,
    newToken,
    enforceRateLimit,
    clientIp,
    useSecureCookie,
    appendSetCookie,
    setVoteCookie: (res, req, token) =>
      setVoteCookie(res, req, token, {
        useSecureCookie,
        appendSetCookie,
      }),
  };
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.use((req, res, next) => {
    if (req.url.startsWith("/api/")) {
      dispatchApi(req, res).catch(next);
      return;
    }
    next();
  });

  app.get("/", (req, res) => {
    try {
      sendPublic(req, res, path.join(PUBLIC, "index.html"));
    } catch (error) {
      if (error instanceof RequestError) {
        json(res, error.status, { error: error.message });
        return;
      }
      throw error;
    }
  });

  app.get(/.*/, (req, res) => {
    try {
      const filePath = publicPath(req.path);
      if (!filePath) {
        throw new RequestError(404, "Deze pagina bestaat niet.");
      }
      sendPublic(req, res, filePath);
    } catch (error) {
      if (error instanceof RequestError) {
        json(res, error.status, { error: error.message });
        return;
      }
      throw error;
    }
  });

  app.use((error, _req, res, _next) => {
    console.error(error);
    if (!res.headersSent) {
      json(res, 500, { error: "Er ging iets mis. Probeer opnieuw." });
    }
  });

  return app;
}

export { dispatchApi, MAX_AUDIO_BYTES };
