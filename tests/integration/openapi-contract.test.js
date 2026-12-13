import fs from "node:fs";
import path from "node:path";
import { load as loadYaml } from "js-yaml";
import jwt from "jsonwebtoken";
import request from "supertest";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import {
  createApp,
  parseExtraCorsOrigins,
  buildDefaultCorsOrigins,
} from "../../server/index.js";
import { getDb } from "../../server/db.js";
import { registerUser, loginUser, signUserToken } from "../../server/auth.js";
import { createTeamWithLeader } from "../../server/teams.js";
import { CURRENT_POLICY_VERSION } from "../../shared/policy.js";
import {
  startTestMongo,
  stopTestMongo,
  clearCollections,
  createConsentedUser,
  makeReport,
} from "./setupDb.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const OPENAPI_PATH = path.join(REPO_ROOT, "contracts", "openapi.yaml");
const FIXTURES_DIR = path.join(REPO_ROOT, "contracts", "fixtures");

const openapi = /** @type {any} */ (loadYaml(fs.readFileSync(OPENAPI_PATH, "utf8")));

/**
 * Resolves a local OpenAPI `$ref` (e.g. `#/components/schemas/TokenResponse`).
 */
function resolveSchema(schema, doc) {
  if (!schema || typeof schema !== "object") return schema;
  if (typeof schema.$ref === "string") {
    const match = schema.$ref.match(/^#\/components\/schemas\/([A-Za-z0-9_]+)$/);
    if (!match) throw new Error(`Unsupported $ref: ${schema.$ref}`);
    const target = doc.components?.schemas?.[match[1]];
    if (!target) throw new Error(`Missing schema definition for $ref: ${schema.$ref}`);
    return resolveSchema(target, doc);
  }
  return schema;
}

/**
 * Validates a runtime JSON value against an OpenAPI 3.1 schema object.
 * Returns an array of human-readable error strings (empty array = valid).
 */
function validateAgainstSchema(value, rawSchema, doc, loc = "$") {
  const schema = resolveSchema(rawSchema, doc);
  if (!schema || typeof schema !== "object") return [];

  if (Array.isArray(schema.oneOf)) {
    const branchErrors = schema.oneOf.map((branch) =>
      validateAgainstSchema(value, branch, doc, loc),
    );
    const passing = branchErrors.filter((errs) => errs.length === 0).length;
    if (passing === 1) return [];
    return [
      `${loc}: expected value to match exactly 1 oneOf branch (matched ${passing}); value=${JSON.stringify(value)}`,
    ];
  }

  if (Array.isArray(schema.anyOf)) {
    const anyPass = schema.anyOf.some(
      (branch) => validateAgainstSchema(value, branch, doc, loc).length === 0,
    );
    return anyPass ? [] : [`${loc}: value did not match any anyOf branch`];
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.includes(value)) {
      return [`${loc}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`];
    }
    return [];
  }

  if (Array.isArray(schema.type)) {
    const matched = schema.type.some(
      (t) => validateAgainstSchema(value, { ...schema, type: t }, doc, loc).length === 0,
    );
    if (!matched) {
      return [`${loc}: expected type in ${JSON.stringify(schema.type)}, got ${value === null ? "null" : typeof value}`];
    }
    return [];
  }

  switch (schema.type) {
    case "null":
      return value === null ? [] : [`${loc}: expected null, got ${typeof value}`];
    case "string":
      return typeof value === "string" ? [] : [`${loc}: expected string, got ${typeof value}`];
    case "boolean":
      return typeof value === "boolean" ? [] : [`${loc}: expected boolean, got ${typeof value}`];
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? []
        : [`${loc}: expected finite number, got ${JSON.stringify(value)}`];
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
        ? []
        : [`${loc}: expected integer, got ${JSON.stringify(value)}`];
    case "array": {
      if (!Array.isArray(value)) return [`${loc}: expected array, got ${typeof value}`];
      const errors = [];
      if (schema.items) {
        value.forEach((item, idx) => {
          errors.push(...validateAgainstSchema(item, schema.items, doc, `${loc}[${idx}]`));
        });
      }
      return errors;
    }
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return [`${loc}: expected object, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`];
      }
      const errors = [];
      const props = schema.properties && typeof schema.properties === "object" ? schema.properties : null;
      const required = Array.isArray(schema.required) ? schema.required : [];

      for (const reqKey of required) {
        if (!(reqKey in value)) {
          errors.push(`${loc}.${reqKey}: missing required property`);
        }
      }

      if (props) {
        for (const [key, propVal] of Object.entries(value)) {
          if (key in props) {
            errors.push(...validateAgainstSchema(propVal, props[key], doc, `${loc}.${key}`));
          } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
            errors.push(
              ...validateAgainstSchema(propVal, schema.additionalProperties, doc, `${loc}.${key}`),
            );
          } else if (schema.additionalProperties !== true) {
            errors.push(`${loc}.${key}: undocumented extra property`);
          }
        }
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        for (const [key, propVal] of Object.entries(value)) {
          errors.push(
            ...validateAgainstSchema(propVal, schema.additionalProperties, doc, `${loc}.${key}`),
          );
        }
      }

      return errors;
    }
    default:
      return [];
  }
}

function assertMatchesContract(method, routePath, res) {
  const pathItem = openapi.paths?.[routePath];
  expect(pathItem, `Missing OpenAPI path: ${routePath}`).toBeDefined();

  const op = pathItem[method.toLowerCase()];
  expect(op, `Missing OpenAPI operation: ${method.toUpperCase()} ${routePath}`).toBeDefined();

  const statusKey = String(res.status);
  const respSpec = op.responses?.[statusKey];
  expect(
    respSpec,
    `Undocumented HTTP ${statusKey} for ${method.toUpperCase()} ${routePath} (body=${JSON.stringify(res.body)})`,
  ).toBeDefined();

  const jsonSchema = respSpec.content?.["application/json"]?.schema;
  if (!jsonSchema) {
    expect(res.text || "").toBe("");
    return;
  }

  expect(res.headers["content-type"]).toMatch(/application\/json/i);
  const errors = validateAgainstSchema(res.body, jsonSchema, openapi, `${method.toUpperCase()} ${routePath} ${statusKey}`);
  expect(errors, errors.join("\n")).toEqual([]);
}

function assertJwtMatchesClaimsContract(tokenStr) {
  const decoded = jwt.decode(tokenStr);
  expect(decoded).toBeTruthy();
  const errors = validateAgainstSchema(
    decoded,
    { $ref: "#/components/schemas/MagicEyeJwtClaims" },
    openapi,
    "JWT",
  );
  expect(errors, errors.join("\n")).toEqual([]);
  return /** @type {Record<string, any>} */ (decoded);
}

function listExpressApiOperations(app) {
  const stack = app._router?.stack || app.router?.stack || [];
  const ops = [];
  for (const layer of stack) {
    if (!layer.route || !layer.route.path) continue;
    const rawPath = String(layer.route.path);
    if (!rawPath.startsWith("/api/")) continue;
    const openApiPath = rawPath.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    for (const [method, enabled] of Object.entries(layer.route.methods || {})) {
      if (enabled) ops.push(`${method.toUpperCase()} ${openApiPath}`);
    }
  }
  return ops.sort();
}

function listOpenApiOperations(doc) {
  const ops = [];
  const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
  for (const [routePath, item] of Object.entries(doc.paths || {})) {
    for (const method of Object.keys(item || {})) {
      if (methods.has(method.toLowerCase())) {
        ops.push(`${method.toUpperCase()} ${routePath}`);
      }
    }
  }
  return ops.sort();
}

describe("Provider OpenAPI Contract (contracts/openapi.yaml) & GT Map CORS", () => {
  let mongod;
  let app;

  beforeAll(async () => {
    const started = await startTestMongo();
    mongod = started.mongod;
    app = createApp();
  }, 60_000);

  afterAll(async () => {
    await stopTestMongo(mongod);
  });

  beforeEach(async () => {
    await clearCollections();
  });

  describe("1. Express /api/* route inventory parity with contracts/openapi.yaml", () => {
    it("declares every Express /api/* operation in contracts/openapi.yaml with zero drift", () => {
      expect(listExpressApiOperations(app)).toEqual(listOpenApiOperations(openapi));
    });
  });

  describe("2. Live Express HTTP responses & JWT claims conform to contracts/openapi.yaml", () => {
    it("validates GET /api/policy/status (200)", async () => {
      const res = await request(app).get("/api/policy/status").expect(200);
      assertMatchesContract("GET", "/api/policy/status", res);
    });

    it("validates POST /api/auth/login (200, 400, 401, 403, 429) and signUserToken() JWT claims", async () => {
      const res400 = await request(app).post("/api/auth/login").send({}).expect(400);
      assertMatchesContract("POST", "/api/auth/login", res400);

      const res401 = await request(app)
        .post("/api/auth/login")
        .send({ username: "missing", password: "wrong" })
        .expect(401);
      assertMatchesContract("POST", "/api/auth/login", res401);

      await registerUser("contract_user", "Pass1234!");
      const res200 = await request(app)
        .post("/api/auth/login")
        .send({ username: "contract_user", password: "Pass1234!" })
        .expect(200);
      assertMatchesContract("POST", "/api/auth/login", res200);
      const claims = assertJwtMatchesClaimsContract(res200.body.token);
      expect(claims.username).toBe("contract_user");
      expect(claims.exp - claims.iat).toBe(3600);

      // Direct signUserToken() contract check
      const dbUser = await getDb().collection("users").findOne({ username: "contract_user" });
      assertJwtMatchesClaimsContract(signUserToken(dbUser));

      // Banned user -> 403
      await getDb()
        .collection("users")
        .updateOne({ username: "contract_user" }, { $set: { bannedSince: new Date() } });
      const res403 = await request(app)
        .post("/api/auth/login")
        .send({ username: "contract_user", password: "Pass1234!" })
        .expect(403);
      assertMatchesContract("POST", "/api/auth/login", res403);

      // Rate-limited -> 429
      const limitedApp = createApp({ loginRateLimit: { max: 1, windowMs: 60_000 } });
      await request(limitedApp).post("/api/auth/login").send({ username: "x", password: "y" }).expect(401);
      const res429 = await request(limitedApp)
        .post("/api/auth/login")
        .send({ username: "x", password: "y" })
        .expect(429);
      assertMatchesContract("POST", "/api/auth/login", res429);
    });

    it("validates POST /api/auth/refresh (200, 400, 401, 403, 409, 429)", async () => {
      const res400 = await request(app).post("/api/auth/refresh").send({}).expect(400);
      assertMatchesContract("POST", "/api/auth/refresh", res400);

      const res401Invalid = await request(app)
        .post("/api/auth/refresh")
        .send({ refreshToken: "non-existent-refresh-token" })
        .expect(401);
      assertMatchesContract("POST", "/api/auth/refresh", res401Invalid);

      await registerUser("refresh_user", "Pass1234!");
      const loginRes = await loginUser("refresh_user", "Pass1234!");

      // Rotate -> 200 + valid JWT claims
      const res200 = await request(app)
        .post("/api/auth/refresh")
        .send({ refreshToken: loginRes.refreshToken })
        .expect(200);
      assertMatchesContract("POST", "/api/auth/refresh", res200);
      assertJwtMatchesClaimsContract(res200.body.token);

      // Replay old refresh token within 10s grace window -> 409
      const res409 = await request(app)
        .post("/api/auth/refresh")
        .send({ refreshToken: loginRes.refreshToken })
        .expect(409);
      assertMatchesContract("POST", "/api/auth/refresh", res409);

      // Ban user and attempt refresh with active token -> 403
      await getDb()
        .collection("users")
        .updateOne({ username: "refresh_user" }, { $set: { bannedSince: new Date() } });
      const res403 = await request(app)
        .post("/api/auth/refresh")
        .send({ refreshToken: res200.body.refreshToken })
        .expect(403);
      assertMatchesContract("POST", "/api/auth/refresh", res403);

      // Rate-limited -> 429
      const limitedApp = createApp({ refreshRateLimit: { max: 1, windowMs: 60_000 } });
      await request(limitedApp)
        .post("/api/auth/refresh")
        .send({ refreshToken: "bad-1" })
        .expect(401);
      const res429 = await request(limitedApp)
        .post("/api/auth/refresh")
        .send({ refreshToken: "bad-2" })
        .expect(429);
      assertMatchesContract("POST", "/api/auth/refresh", res429);
    });

    it("validates POST/GET /api/auth/session/{sessionId} (204, 400, 200, 404)", async () => {
      const res400 = await request(app).post("/api/auth/session/s-bad").send({}).expect(400);
      assertMatchesContract("POST", "/api/auth/session/{sessionId}", res400);

      const res404Before = await request(app).get("/api/auth/session/s-1").expect(404);
      assertMatchesContract("GET", "/api/auth/session/{sessionId}", res404Before);

      // Token-only legacy handoff
      const res204Legacy = await request(app)
        .post("/api/auth/session/s-1")
        .send({ token: "jwt-legacy" })
        .expect(204);
      assertMatchesContract("POST", "/api/auth/session/{sessionId}", res204Legacy);

      const res200Legacy = await request(app).get("/api/auth/session/s-1").expect(200);
      assertMatchesContract("GET", "/api/auth/session/{sessionId}", res200Legacy);

      // Token + refreshToken handoff
      const res204Full = await request(app)
        .post("/api/auth/session/s-2")
        .send({ token: "jwt-full", refreshToken: "rt-full" })
        .expect(204);
      assertMatchesContract("POST", "/api/auth/session/{sessionId}", res204Full);

      const res200Full = await request(app).get("/api/auth/session/s-2").expect(200);
      assertMatchesContract("GET", "/api/auth/session/{sessionId}", res200Full);
      expect(res200Full.body.refreshToken).toBe("rt-full");
    });

    it("validates POST/DELETE /api/consent (200, 401, 403)", async () => {
      const post401 = await request(app).post("/api/consent").expect(401);
      assertMatchesContract("POST", "/api/consent", post401);

      const del401 = await request(app).delete("/api/consent").expect(401);
      assertMatchesContract("DELETE", "/api/consent", del401);

      await registerUser("consent_user", "Pass1234!");
      const { token } = await loginUser("consent_user", "Pass1234!");

      const post200 = await request(app)
        .post("/api/consent")
        .set("Authorization", `Bearer ${token}`)
        .expect(200);
      assertMatchesContract("POST", "/api/consent", post200);
      const grantedClaims = assertJwtMatchesClaimsContract(post200.body.token);
      expect(grantedClaims.consentedPolicyVersion).toBe(CURRENT_POLICY_VERSION);

      const del200 = await request(app)
        .delete("/api/consent")
        .set("Authorization", `Bearer ${post200.body.token}`)
        .expect(200);
      assertMatchesContract("DELETE", "/api/consent", del200);
      const withdrawnClaims = assertJwtMatchesClaimsContract(del200.body.token);
      expect(withdrawnClaims.consentedAt).toBeNull();
      expect(withdrawnClaims.consentedPolicyVersion).toBeNull();

      await getDb()
        .collection("users")
        .updateOne({ username: "consent_user" }, { $set: { bannedSince: new Date() } });
      const post403 = await request(app)
        .post("/api/consent")
        .set("Authorization", `Bearer ${token}`)
        .expect(403);
      assertMatchesContract("POST", "/api/consent", post403);

      const del403 = await request(app)
        .delete("/api/consent")
        .set("Authorization", `Bearer ${token}`)
        .expect(403);
      assertMatchesContract("DELETE", "/api/consent", del403);
    });

    it("validates POST /api/reports, GET /api/reports/last, and GET /api/reports/cityState (200, 204, 400, 401, 403, 428)", async () => {
      // Unauthenticated 401 across all 3 endpoints
      assertMatchesContract("POST", "/api/reports", await request(app).post("/api/reports").send({}).expect(401));
      assertMatchesContract(
        "GET",
        "/api/reports/last",
        await request(app).get("/api/reports/last?cityId=101&worldId=us145").expect(401),
      );
      assertMatchesContract(
        "GET",
        "/api/reports/cityState",
        await request(app).get("/api/reports/cityState?cityId=101&worldId=us145").expect(401),
      );

      // Unconsented -> 428 (initial_consent & policy_updated)
      await registerUser("unconsented", "Pass1234!");
      const { token: unconsentedToken } = await loginUser("unconsented", "Pass1234!");
      assertMatchesContract(
        "POST",
        "/api/reports",
        await request(app)
          .post("/api/reports")
          .set("Authorization", `Bearer ${unconsentedToken}`)
          .send({ scriptVersion: "0.1.0", reports: [makeReport()] })
          .expect(428),
      );
      assertMatchesContract(
        "GET",
        "/api/reports/last",
        await request(app)
          .get("/api/reports/last?cityId=101&worldId=us145")
          .set("Authorization", `Bearer ${unconsentedToken}`)
          .expect(428),
      );
      assertMatchesContract(
        "GET",
        "/api/reports/cityState",
        await request(app)
          .get("/api/reports/cityState?cityId=101&worldId=us145")
          .set("Authorization", `Bearer ${unconsentedToken}`)
          .expect(428),
      );

      await getDb()
        .collection("users")
        .updateOne(
          { username: "unconsented" },
          { $set: { consentedAt: new Date(), consentedPolicyVersion: "2020-01-01" } },
        );
      assertMatchesContract(
        "GET",
        "/api/reports/cityState",
        await request(app)
          .get("/api/reports/cityState?cityId=101&worldId=us145")
          .set("Authorization", `Bearer ${unconsentedToken}`)
          .expect(428),
      );

      // Consented happy & 400 paths
      const { token } = await createConsentedUser("reporter");

      assertMatchesContract(
        "POST",
        "/api/reports",
        await request(app)
          .post("/api/reports")
          .set("Authorization", `Bearer ${token}`)
          .send({ scriptVersion: "0.1.0", reports: [] })
          .expect(400),
      );
      assertMatchesContract(
        "GET",
        "/api/reports/last",
        await request(app)
          .get("/api/reports/last?cityId=bad")
          .set("Authorization", `Bearer ${token}`)
          .expect(400),
      );
      assertMatchesContract(
        "GET",
        "/api/reports/cityState",
        await request(app)
          .get("/api/reports/cityState?worldId=us145")
          .set("Authorization", `Bearer ${token}`)
          .expect(400),
      );

      // Empty state before first report
      assertMatchesContract(
        "GET",
        "/api/reports/last",
        await request(app)
          .get("/api/reports/last?cityId=101&worldId=us145")
          .set("Authorization", `Bearer ${token}`)
          .expect(200),
      );
      assertMatchesContract(
        "GET",
        "/api/reports/cityState",
        await request(app)
          .get("/api/reports/cityState?cityId=101&worldId=us145")
          .set("Authorization", `Bearer ${token}`)
          .expect(200),
      );

      // Submit report -> 204, then non-empty 200 responses
      assertMatchesContract(
        "POST",
        "/api/reports",
        await request(app)
          .post("/api/reports")
          .set("Authorization", `Bearer ${token}`)
          .send({ scriptVersion: "0.1.0", reports: [makeReport({ cityId: 101 })] })
          .expect(204),
      );
      assertMatchesContract(
        "GET",
        "/api/reports/last",
        await request(app)
          .get("/api/reports/last?cityId=101&worldId=us145")
          .set("Authorization", `Bearer ${token}`)
          .expect(200),
      );
      assertMatchesContract(
        "GET",
        "/api/reports/cityState",
        await request(app)
          .get("/api/reports/cityState?cityId=101&worldId=us145")
          .set("Authorization", `Bearer ${token}`)
          .expect(200),
      );

      // Banned -> 403 across all 3 endpoints
      await getDb()
        .collection("users")
        .updateOne({ username: "reporter" }, { $set: { bannedSince: new Date() } });
      assertMatchesContract(
        "POST",
        "/api/reports",
        await request(app)
          .post("/api/reports")
          .set("Authorization", `Bearer ${token}`)
          .send({ scriptVersion: "0.1.0", reports: [makeReport()] })
          .expect(403),
      );
      assertMatchesContract(
        "GET",
        "/api/reports/last",
        await request(app)
          .get("/api/reports/last?cityId=101&worldId=us145")
          .set("Authorization", `Bearer ${token}`)
          .expect(403),
      );
      assertMatchesContract(
        "GET",
        "/api/reports/cityState",
        await request(app)
          .get("/api/reports/cityState?cityId=101&worldId=us145")
          .set("Authorization", `Bearer ${token}`)
          .expect(403),
      );
    });

    it("validates POST /api/reports/cityStates and /api/teams* endpoints against OpenAPI v1.2.0", async () => {
      // Unauthenticated -> 401
      assertMatchesContract(
        "POST",
        "/api/reports/cityStates",
        await request(app).post("/api/reports/cityStates").send({ worldId: "us145", cityIds: [1] }).expect(401),
      );
      assertMatchesContract("GET", "/api/teams", await request(app).get("/api/teams").expect(401));
      assertMatchesContract(
        "POST",
        "/api/teams/join",
        await request(app).post("/api/teams/join").send({ code: "abc" }).expect(401),
      );

      // Unconsented -> 428
      await registerUser("unconsented_teams", "Pass1234!");
      const { token: unconsentedToken } = await loginUser("unconsented_teams", "Pass1234!");
      assertMatchesContract(
        "POST",
        "/api/reports/cityStates",
        await request(app)
          .post("/api/reports/cityStates")
          .set("Authorization", `Bearer ${unconsentedToken}`)
          .send({ worldId: "us145", cityIds: [1] })
          .expect(428),
      );
      assertMatchesContract(
        "GET",
        "/api/teams",
        await request(app)
          .get("/api/teams")
          .set("Authorization", `Bearer ${unconsentedToken}`)
          .expect(428),
      );

      // Consented leader & member
      const { token: leaderToken } = await createConsentedUser("contract_leader");
      const { token: memberToken } = await createConsentedUser("contract_member");

      // Invalid requests -> 400
      assertMatchesContract(
        "POST",
        "/api/reports/cityStates",
        await request(app)
          .post("/api/reports/cityStates")
          .set("Authorization", `Bearer ${leaderToken}`)
          .send({ worldId: "us145", cityIds: [] })
          .expect(400),
      );
      assertMatchesContract(
        "GET",
        "/api/teams",
        await request(app)
          .get("/api/teams?worldId=bad-world!")
          .set("Authorization", `Bearer ${leaderToken}`)
          .expect(400),
      );
      assertMatchesContract(
        "POST",
        "/api/teams/join",
        await request(app)
          .post("/api/teams/join")
          .set("Authorization", `Bearer ${memberToken}`)
          .send({ code: "" })
          .expect(400),
      );
      assertMatchesContract(
        "POST",
        "/api/teams/{teamId}/invites",
        await request(app)
          .post("/api/teams/not-an-object-id/invites")
          .set("Authorization", `Bearer ${leaderToken}`)
          .send({})
          .expect(400),
      );

      // Submit report + own_only batch read
      await request(app)
        .post("/api/reports")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({
          scriptVersion: "0.1.0",
          reports: [makeReport({ cityId: 101, worldId: "us145", allianceId: 77, supportTroops: { bireme: 20 } })],
        })
        .expect(204);

      assertMatchesContract(
        "POST",
        "/api/reports/cityStates",
        await request(app)
          .post("/api/reports/cityStates")
          .set("Authorization", `Bearer ${memberToken}`)
          .send({ worldId: "us145", cityIds: [101] })
          .expect(200),
      );

      // Create team via helper -> leader creates/lists/revokes invites, member joins & leaves
      const { team } = await createTeamWithLeader(getDb(), {
        worldId: "us145",
        allianceId: 77,
        name: "Contract Team",
        leaderUsername: "contract_leader",
      });

      assertMatchesContract(
        "GET",
        "/api/teams",
        await request(app)
          .get("/api/teams?worldId=us145")
          .set("Authorization", `Bearer ${leaderToken}`)
          .expect(200),
      );

      const createdInvite = await request(app)
        .post(`/api/teams/${team.teamId}/invites`)
        .set("Authorization", `Bearer ${leaderToken}`)
        .send({ label: "Main", expiresInHours: 24, maxUses: 10 })
        .expect(201);
      assertMatchesContract("POST", "/api/teams/{teamId}/invites", createdInvite);

      assertMatchesContract(
        "GET",
        "/api/teams/{teamId}/invites",
        await request(app)
          .get(`/api/teams/${team.teamId}/invites`)
          .set("Authorization", `Bearer ${leaderToken}`)
          .expect(200),
      );

      // Non-leader forbidden -> 403
      assertMatchesContract(
        "GET",
        "/api/teams/{teamId}/invites",
        await request(app)
          .get(`/api/teams/${team.teamId}/invites`)
          .set("Authorization", `Bearer ${memberToken}`)
          .expect(403),
      );

      // Join -> 200
      assertMatchesContract(
        "POST",
        "/api/teams/join",
        await request(app)
          .post("/api/teams/join")
          .set("Authorization", `Bearer ${memberToken}`)
          .send({ code: createdInvite.body.code })
          .expect(200),
      );

      // Leader batch read (full + coverage_only) -> 200
      assertMatchesContract(
        "POST",
        "/api/reports/cityStates",
        await request(app)
          .post("/api/reports/cityStates")
          .set("Authorization", `Bearer ${leaderToken}`)
          .send({ worldId: "us145", cityIds: [101] })
          .expect(200),
      );
      assertMatchesContract(
        "POST",
        "/api/reports/cityStates",
        await request(app)
          .post("/api/reports/cityStates")
          .set("Authorization", `Bearer ${leaderToken}`)
          .send({ worldId: "us145", cityIds: [101], mode: "coverage_only" })
          .expect(200),
      );

      // Revoke invite -> 204; unknown invite -> 404
      assertMatchesContract(
        "DELETE",
        "/api/teams/{teamId}/invites/{inviteId}",
        await request(app)
          .delete(`/api/teams/${team.teamId}/invites/${createdInvite.body.id}`)
          .set("Authorization", `Bearer ${leaderToken}`)
          .expect(204),
      );
      assertMatchesContract(
        "DELETE",
        "/api/teams/{teamId}/invites/{inviteId}",
        await request(app)
          .delete(`/api/teams/${team.teamId}/invites/675b8c9d1a2b3c4d5e6f7099`)
          .set("Authorization", `Bearer ${leaderToken}`)
          .expect(404),
      );

      // Sole leader leave -> 409; member leave -> 204; second member leave -> 404
      assertMatchesContract(
        "DELETE",
        "/api/teams/{teamId}/membership",
        await request(app)
          .delete(`/api/teams/${team.teamId}/membership`)
          .set("Authorization", `Bearer ${leaderToken}`)
          .expect(409),
      );
      assertMatchesContract(
        "DELETE",
        "/api/teams/{teamId}/membership",
        await request(app)
          .delete(`/api/teams/${team.teamId}/membership`)
          .set("Authorization", `Bearer ${memberToken}`)
          .expect(204),
      );
      assertMatchesContract(
        "DELETE",
        "/api/teams/{teamId}/membership",
        await request(app)
          .delete(`/api/teams/${team.teamId}/membership`)
          .set("Authorization", `Bearer ${memberToken}`)
          .expect(404),
      );

      // Rate-limited batch read & team join -> 429
      const limitedApp = createApp({
        cityStatesRateLimit: { max: 1, windowMs: 60_000 },
        teamJoinRateLimit: { max: 1, windowMs: 60_000 },
      });
      await request(limitedApp)
        .post("/api/reports/cityStates")
        .set("Authorization", `Bearer ${leaderToken}`)
        .send({ worldId: "us145", cityIds: [101] })
        .expect(200);
      assertMatchesContract(
        "POST",
        "/api/reports/cityStates",
        await request(limitedApp)
          .post("/api/reports/cityStates")
          .set("Authorization", `Bearer ${leaderToken}`)
          .send({ worldId: "us145", cityIds: [101] })
          .expect(429),
      );
      await request(limitedApp)
        .post("/api/teams/join")
        .set("Authorization", `Bearer ${memberToken}`)
        .send({ code: "bad-1" })
        .expect(404);
      assertMatchesContract(
        "POST",
        "/api/teams/join",
        await request(limitedApp)
          .post("/api/teams/join")
          .set("Authorization", `Bearer ${memberToken}`)
          .send({ code: "bad-2" })
          .expect(429),
      );
    });
  });

  describe("3. GT Map CORS & optional CORS_EXTRA_ORIGINS", () => {
    it("allows https://map.grasstouchers.gg and https://*.grepolis.com on API & preflight OPTIONS requests", async () => {
      for (const origin of ["https://map.grasstouchers.gg", "https://us145.grepolis.com"]) {
        const getRes = await request(app)
          .get("/api/policy/status")
          .set("Origin", origin)
          .expect(200);
        expect(getRes.headers["access-control-allow-origin"]).toBe(origin);

        const preflight = await request(app)
          .options("/api/reports/cityState")
          .set("Origin", origin)
          .set("Access-Control-Request-Method", "GET")
          .set("Access-Control-Request-Headers", "Authorization, Content-Type")
          .expect(204);
        expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
        expect(preflight.headers["access-control-allow-methods"]).toContain("GET");
        expect(preflight.headers["access-control-allow-methods"]).toContain("POST");
        expect(preflight.headers["access-control-allow-methods"]).toContain("DELETE");
        expect(preflight.headers["access-control-allow-headers"]).toMatch(/Authorization/i);
        expect(preflight.headers["access-control-allow-headers"]).toMatch(/Content-Type/i);
      }

      // Spoofed/insecure origins remain rejected
      for (const badOrigin of [
        "http://map.grasstouchers.gg",
        "https://evil-map.grasstouchers.gg",
        "https://map.grasstouchers.gg.evil.com",
        "https://evil-grepolis.com",
        "https://grepolis.com.evil.com",
        "http://us145.grepolis.com",
      ]) {
        const res = await request(app)
          .get("/api/policy/status")
          .set("Origin", badOrigin)
          .expect(200);
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      }
    });

    it("supports comma-separated CORS_EXTRA_ORIGINS for local dev while ignoring wildcard '*'", async () => {
      expect(parseExtraCorsOrigins(" http://localhost:3000 , http://127.0.0.1:3000/ , * , ")).toEqual([
        "http://localhost:3000",
        "http://127.0.0.1:3000",
      ]);
      expect(parseExtraCorsOrigins("")).toEqual([]);
      expect(parseExtraCorsOrigins(undefined)).toEqual([]);

      const devApp = createApp({
        corsOrigin: buildDefaultCorsOrigins("http://localhost:3000, http://127.0.0.1:3000/, *"),
      });

      for (const allowed of [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "https://map.grasstouchers.gg",
        "https://us145.grepolis.com",
      ]) {
        const res = await request(devApp)
          .get("/api/policy/status")
          .set("Origin", allowed)
          .expect(200);
        expect(res.headers["access-control-allow-origin"]).toBe(allowed);
      }

      for (const blocked of ["http://localhost:4000", "https://evil.example"]) {
        const res = await request(devApp)
          .get("/api/policy/status")
          .set("Origin", blocked)
          .expect(200);
        expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      }
    });
  });

  describe("4. Golden contract fixtures (contracts/fixtures/*.json) conform to contracts/openapi.yaml", () => {
    const fixtureSchemas = [
      ["auth-token.json", "TokenResponse"],
      ["auth-tokens.json", "AuthTokensResponse"],
      ["batch-city-states-coverage.json", "BatchCityStatesResponse"],
      ["batch-city-states-leader.json", "BatchCityStatesResponse"],
      ["batch-city-states-own.json", "BatchCityStatesResponse"],
      ["city-state-empty.json", "CityStateResponse"],
      ["city-state.json", "CityStateResponse"],
      ["consent-granted.json", "ConsentResponse"],
      ["consent-required-428.json", "ConsentRequiredError"],
      ["consent-withdrawn.json", "ConsentWithdrawResponse"],
      ["error-401.json", "ErrorResponse"],
      ["error-403-banned.json", "ErrorResponse"],
      ["error-409-rotated.json", "ErrorResponse"],
      ["last-report.json", "LastReportResponse"],
      ["policy-status-upcoming.json", "PolicyStatusResponse"],
      ["policy-status.json", "PolicyStatusResponse"],
      ["team-invite-created.json", "TeamInviteCreatedResponse"],
      ["team-invites-list.json", "TeamInvitesListResponse"],
      ["team-membership.json", "TeamMembershipSummary"],
      ["teams-list.json", "TeamsListResponse"],
    ];

    it("validates every golden fixture file and embedded JWT fixture claims", () => {
      const filesOnDisk = fs
        .readdirSync(FIXTURES_DIR)
        .filter((f) => f.endsWith(".json"))
        .sort();
      expect(filesOnDisk).toEqual(fixtureSchemas.map(([f]) => f).sort());

      for (const [fileName, schemaName] of fixtureSchemas) {
        const body = JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, fileName), "utf8"));
        const errors = validateAgainstSchema(
          body,
          { $ref: `#/components/schemas/${schemaName}` },
          openapi,
          fileName,
        );
        expect(errors, errors.join("\n")).toEqual([]);

        if (typeof body.token === "string") {
          assertJwtMatchesClaimsContract(body.token);
        }
      }
    });
  });
});
