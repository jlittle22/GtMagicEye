import { MongoMemoryServer } from "mongodb-memory-server";
import { connectDb, closeDb, getDb } from "../../server/db.js";
import { registerUser, loginUser } from "../../server/auth.js";
import { CURRENT_POLICY_VERSION } from "../../shared/policy.js";

export async function startTestMongo() {
  const mongod = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongod.getUri();
  process.env.MONGODB_DB = "gtme_integration_test";
  process.env.JWT_SECRET = "integration-test-jwt-secret-key-32bytes";
  await closeDb();
  const db = await connectDb();
  return { mongod, db };
}

export async function stopTestMongo(mongod) {
  await closeDb();
  if (mongod) await mongod.stop();
}

export async function clearCollections() {
  const db = getDb();
  for (const name of [
    "users",
    "reports",
    "cityState",
    "players",
    "suppressedPlayers",
    "refreshTokens",
    "teams",
    "teamMemberships",
    "teamInvites",
  ]) {
    await db.collection(name).deleteMany({});
  }
}

export async function createConsentedUser(username, password = "Password123!") {
  await registerUser(username, password);
  await getDb()
    .collection("users")
    .updateOne(
      { username },
      {
        $set: {
          consentedAt: new Date(),
          consentedPolicyVersion: CURRENT_POLICY_VERSION,
        },
      },
    );
  const { token, refreshToken } = await loginUser(username, password);
  const user = await getDb().collection("users").findOne({ username });
  return { user, token, refreshToken };
}

export function makeReport(overrides = {}) {
  return {
    cityId: 101,
    cityName: "Thermopylae",
    worldId: "us145",
    playerId: 500,
    playerName: "Leonidas",
    allianceId: 77,
    x: 450,
    y: 510,
    troops: { sword: 120, archer: 80 },
    observedAt: new Date().toISOString(),
    ...overrides,
  };
}
